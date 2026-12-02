import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FlatCompat } from '@eslint/eslintrc'

const compat = new FlatCompat({ baseDirectory: dirname(fileURLToPath(import.meta.url)) })

const config = [
  {
    ignores: [
      '.next/**',
      'node_modules/**',
      'next-env.d.ts',
      'public/**',
      // Standalone art tooling and the TLA+ viewer are not part of the app.
      'docs/referral-hq/art/**',
      'docs/rewards/art/**',
      'docs/statecharts/order-points/view.mts',
    ],
  },
  ...compat.extends('next/core-web-vitals', 'next/typescript'),
  {
    rules: {
      // Unused values are allowed only when deliberately named with a leading underscore.
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // next.config.ts sets images.unoptimized, so next/image would not optimize anything;
      // plain <img> is the deliberate choice for user uploads and CDN media.
      '@next/next/no-img-element': 'off',
    },
  },
  {
    // The AWS Lambda and the one-off AWS scripts are CommonJS by design.
    files: ['scripts/**/*.js'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
]

export default config
