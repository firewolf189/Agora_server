export function validUnicodeName(value) {
  return typeof value === "string"
    && /^[\p{L}\p{N}](?:[\p{L}\p{N}_-]{0,62}[\p{L}\p{N}])?$/u.test(value);
}
