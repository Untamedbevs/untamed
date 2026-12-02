import { NextRequest, NextResponse } from 'next/server'
import {
  CreateMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  UploadPartCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { resolveMember } from '@/lib/auth/resolve-member'
import { buildUserUploadKey, getS3Client, s3PublicUrl } from '@/lib/storage/s3'
import {
  MULTIPART_MAX_PARTS,
  UPLOAD_MAX_BYTES,
  allowedPartSize,
  allowedUploadSize,
  describeLimit,
  folderOfUserKey,
} from '@/lib/storage/upload-limits'
import { RATE_LIMITS, takeRateLimit } from '@/lib/security/rate-limit'
import { uploadCacheControl } from '@/lib/storage/upload-cache'

export const dynamic = 'force-dynamic'

const ALLOWED_FOLDERS = new Set([
  'ugc/uploads',
  'ugc/recordings',
  'receipts/uploads',
])

// ---------------------------------------------------------------------------
// Upload type allowlist (same rules in all three /api/portal/upload routes).
// Raster images and video only. SVG, HTML and any other type a browser could
// run as active content are refused, so nothing scriptable is published on
// the public media CDN. The filename extension must match the type family.
// ---------------------------------------------------------------------------
const IMAGE_TYPES = new Set([
  'image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/webp', 'image/gif',
  'image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence',
  'image/avif', 'image/bmp', 'image/x-ms-bmp', 'image/tiff',
])
const VIDEO_TYPES = new Set([
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v', 'video/3gpp',
  'video/3gpp2', 'video/x-matroska', 'video/x-msvideo', 'video/avi',
  'video/mpeg', 'video/ogg', 'video/x-ms-wmv',
])
const IMAGE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'gif', 'heic', 'heif', 'hif',
  'avif', 'bmp', 'tif', 'tiff',
])
const VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'mov', 'qt', 'webm', '3gp', '3g2', 'mkv', 'avi', 'mpg', 'mpeg',
  'ogv', 'ogg', 'wmv',
])
const OCTET_STREAM = 'application/octet-stream'

/**
 * Check the caller's filename and content type. Returns the content type to
 * store (exactly as sent, so a signed browser PUT still matches) and a
 * filename whose extension survives buildUserUploadKey's 100-character cut,
 * or null when the upload is not allowed.
 */
function checkUploadType(
  filename: unknown,
  contentType: unknown
): { contentType: string; filename: string } | null {
  if (typeof filename !== 'string' || typeof contentType !== 'string') return null
  const type = contentType.trim()
  if (type.length > 200 || !/^[\x20-\x7e]*$/.test(type)) return null
  const baseType = type.split(';')[0].trim().toLowerCase()

  const name = filename.trim()
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  const stem = dot >= 0 ? name.slice(0, dot) : name

  if (IMAGE_TYPES.has(baseType)) {
    if (dot >= 0 && !IMAGE_EXTENSIONS.has(ext)) return null
  } else if (VIDEO_TYPES.has(baseType)) {
    if (dot >= 0 && !VIDEO_EXTENSIONS.has(ext)) return null
  } else if (baseType === '' || baseType === OCTET_STREAM) {
    // Some browsers report no type for some media files (the portal clients
    // then send application/octet-stream). Browsers download rather than
    // render octet-stream, so allow it, but only with a media extension.
    if (!IMAGE_EXTENSIONS.has(ext) && !VIDEO_EXTENSIONS.has(ext)) return null
  } else {
    return null
  }

  const safeName = name.length > 100 && dot >= 0 ? `${stem.slice(0, 90)}.${ext}` : name
  return { contentType: type || OCTET_STREAM, filename: safeName || 'upload' }
}

interface CompletedPart {
  PartNumber: number
  ETag: string
}

export async function POST(request: NextRequest) {
  try {
    const member = await resolveMember()
    if (!member) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await request.json()
    const action = body.action as string

    if (action === 'init') {
      const { filename, contentType, folder, size } = body
      const targetFolder = folder || 'ugc/uploads'
      if (!ALLOWED_FOLDERS.has(targetFolder)) {
        return NextResponse.json({ error: 'Invalid folder' }, { status: 400 })
      }
      if (allowedUploadSize(targetFolder, size) === null) {
        return NextResponse.json(
          { error: `Files here can be up to ${describeLimit(targetFolder)}.` },
          { status: 413 }
        )
      }
      if (!(await takeRateLimit(RATE_LIMITS.largeUploadPerMember, member.authUserId))) {
        return NextResponse.json(
          { error: 'Too many large uploads started. Please try again in an hour.' },
          { status: 429 }
        )
      }

      const checked = checkUploadType(filename, contentType)
      if (!checked) {
        return NextResponse.json(
          { error: 'Only photo and video files can be uploaded.' },
          { status: 400 }
        )
      }

      const s3Key = buildUserUploadKey(member.authUserId, targetFolder, checked.filename)

      // Content-Type is fixed here, server-side, for the whole multipart
      // object; part uploads cannot change it.
      const cmd = new CreateMultipartUploadCommand({
        Bucket: process.env.AWS_S3_BUCKET!,
        Key: s3Key,
        ContentType: checked.contentType,
        CacheControl: uploadCacheControl(s3Key),
      })

      const result = await getS3Client().send(cmd)

      return NextResponse.json({
        uploadId: result.UploadId,
        s3Key,
        publicUrl: s3PublicUrl(s3Key),
      })
    }

    if (action === 'part-url') {
      const { uploadId, s3Key, partNumber, size } = body
      if (!uploadId || !s3Key || !partNumber) {
        return NextResponse.json({ error: 'Missing fields' }, { status: 400 })
      }
      if (!s3Key.startsWith(`user-uploads/${member.authUserId}/`)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      }
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MULTIPART_MAX_PARTS) {
        return NextResponse.json({ error: 'Invalid part number' }, { status: 400 })
      }
      const partLength = allowedPartSize(size)
      if (partLength === null) {
        return NextResponse.json({ error: 'Invalid part size' }, { status: 400 })
      }

      const cmd = new UploadPartCommand({
        Bucket: process.env.AWS_S3_BUCKET!,
        Key: s3Key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ContentLength: partLength,
      })

      // Content-Length is signed, so each part must be exactly the declared size.
      const presignedUrl = await getSignedUrl(getS3Client(), cmd, {
        expiresIn: 3600,
        signableHeaders: new Set(['content-length']),
      })

      return NextResponse.json({ presignedUrl })
    }

    if (action === 'complete') {
      const { uploadId, s3Key, parts } = body as {
        uploadId: string
        s3Key: string
        parts: CompletedPart[]
      }
      if (!uploadId || !s3Key || !parts || !Array.isArray(parts)) {
        return NextResponse.json({ error: 'Missing fields' }, { status: 400 })
      }
      if (!s3Key.startsWith(`user-uploads/${member.authUserId}/`)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      }

      // Add up what S3 actually received before the file is assembled; over the
      // folder's limit, the upload is cancelled and its parts deleted.
      const folder = folderOfUserKey(s3Key, member.authUserId)
      const max = folder ? UPLOAD_MAX_BYTES[folder] : undefined
      if (!folder || !max) {
        return NextResponse.json({ error: 'Invalid upload' }, { status: 400 })
      }
      let total = 0
      let marker: string | undefined
      do {
        const listed = await getS3Client().send(
          new ListPartsCommand({
            Bucket: process.env.AWS_S3_BUCKET!,
            Key: s3Key,
            UploadId: uploadId,
            PartNumberMarker: marker,
          })
        )
        for (const part of listed.Parts ?? []) total += part.Size ?? 0
        marker = listed.IsTruncated ? listed.NextPartNumberMarker : undefined
      } while (marker && total <= max)
      if (total > max) {
        await getS3Client()
          .send(new AbortMultipartUploadCommand({ Bucket: process.env.AWS_S3_BUCKET!, Key: s3Key, UploadId: uploadId }))
          .catch((err) => console.error('[portal/upload/multipart] abort after size check failed:', err))
        return NextResponse.json(
          { error: `Files here can be up to ${describeLimit(folder)}.` },
          { status: 413 }
        )
      }

      const cmd = new CompleteMultipartUploadCommand({
        Bucket: process.env.AWS_S3_BUCKET!,
        Key: s3Key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts
            .sort((a, b) => a.PartNumber - b.PartNumber)
            .map((p) => ({ PartNumber: p.PartNumber, ETag: p.ETag })),
        },
      })

      await getS3Client().send(cmd)

      return NextResponse.json({
        s3Key,
        url: s3PublicUrl(s3Key),
      })
    }

    if (action === 'abort') {
      const { uploadId, s3Key } = body
      if (!uploadId || !s3Key) {
        return NextResponse.json({ error: 'Missing fields' }, { status: 400 })
      }
      if (!s3Key.startsWith(`user-uploads/${member.authUserId}/`)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      }
      await getS3Client().send(
        new AbortMultipartUploadCommand({
          Bucket: process.env.AWS_S3_BUCKET!,
          Key: s3Key,
          UploadId: uploadId,
        })
      )
      return NextResponse.json({ ok: true })
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  } catch (error) {
    console.error('[portal/upload/multipart] Failed:', error)
    return NextResponse.json({ error: 'Multipart upload failed' }, { status: 500 })
  }
}
