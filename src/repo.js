// A tag is a single identity. Never combine part of a new tag with an old one.
export function validRepo(org, name, host) {
  return [org, name].every(s => typeof s === "string" && /^[\w.-]{1,255}$/.test(s) && s !== "." && s !== "..") &&
    (host === null || (typeof host === "string" && /^[a-z0-9.-]{1,253}$/i.test(host)));
}
