// Stand-in for src/lib/storage/s3.ts: every command a route sends to storage is recorded in
// world.s3 and nothing leaves the machine. Set world.s3Failure to make every command fail.
import { world } from '../world.mjs'

export function getS3Client() {
  return {
    send: async (command) => {
      world.s3.push({ name: command.constructor.name, input: command.input })
      if (world.s3Failure) throw world.s3Failure
      return world.s3Result ? world.s3Result(command) : {}
    },
  }
}

export function s3PublicUrl(s3Key) {
  return `https://cdn.untamed.test/${s3Key}`
}

export function buildUserUploadKey(authUserId, folder, filename) {
  return `user-uploads/${authUserId}/${folder.replace(/^\/|\/$/g, '')}/1700000000-test-${filename.toLowerCase()}`
}

export async function signedGetUrl(s3Key, expiresInSeconds = 300) {
  world.s3.push({ name: 'SignedGetUrl', input: { Key: s3Key, expiresIn: expiresInSeconds } })
  if (world.s3Failure) throw world.s3Failure
  return `https://signed.untamed.test/${s3Key}?X-Amz-Expires=${expiresInSeconds}&X-Amz-Signature=test`
}
