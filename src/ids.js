import { customAlphabet } from "nanoid";

const DRAFT_ID_LENGTH = 26;
export const DRAFT_ID_PATTERN = new RegExp(`^([a-z0-9]{12}|[a-z0-9]{${DRAFT_ID_LENGTH}})$`);
const draftId = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", DRAFT_ID_LENGTH);
const internalId = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", 20);

export function newDraftId() {
  return draftId();
}

export function isDraftId(value) {
  return typeof value === "string" && DRAFT_ID_PATTERN.test(value);
}

export function newInternalId() {
  return internalId();
}
