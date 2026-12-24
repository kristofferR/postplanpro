import { customAlphabet } from "nanoid";

const DRAFT_ID_LENGTH = 26;
const draftId = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", DRAFT_ID_LENGTH);
const internalId = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", 20);

export function newDraftId() {
  return draftId();
}

export function isDraftId(value) {
  return typeof value === "string" && (value.length === 12 || value.length === DRAFT_ID_LENGTH)
    && /^[a-z0-9]+$/.test(value);
}

export function newInternalId() {
  return internalId();
}
