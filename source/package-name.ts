export const PACKAGE_NAME_PATTERN =
  '^(?:@[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?|[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)$'

const PACKAGE_NAME = new RegExp(PACKAGE_NAME_PATTERN)

export function isPackageName(value: string): boolean {
  return PACKAGE_NAME.test(value)
}

