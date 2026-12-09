import { v7 } from "uuid";

/** Time-ordered UUIDv7: index-friendly and safe to expose (not enumerable). */
export const newId = (): string => v7();
