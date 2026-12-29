import { z } from "zod";

/** The arguments a model may send. A setting that has a default stays optional. */
export function toolInput(schema: z.ZodType) {
  return z.toJSONSchema(schema, { io: "input" });
}
