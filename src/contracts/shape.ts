export function hasFields<K extends string>(
  value: unknown,
  ...fields: K[]
): value is Record<K, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return (
    Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      return descriptor !== undefined && Object.hasOwn(descriptor, "value");
    })
  );
}

export function isSessionIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
}

export function isSessionRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isArrayOf<T>(
  value: unknown,
  isItem: (item: unknown) => item is T,
  limit = Infinity,
): value is readonly T[] {
  if (!Array.isArray(value) || value.length > limit) return false;
  if (Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index);
    if (!item || !Object.hasOwn(item, "value") || !isItem(item.value)) return false;
  }
  return true;
}
