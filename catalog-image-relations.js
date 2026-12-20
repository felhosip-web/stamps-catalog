export function hasMatchingStampIdentity(stampId, stampUuid, stampUuidById) {
  return typeof stampId === 'string' &&
    typeof stampUuid === 'string' &&
    stampUuid.length > 0 &&
    stampUuidById instanceof Map &&
    stampUuidById.get(stampId) === stampUuid;
}
