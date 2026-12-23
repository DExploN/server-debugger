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
