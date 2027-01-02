/** The 422 shape Zod produces, for a problem only the handler could find. */
export function fieldError(field: string, message: string) {
  return {
    success: false as const,
    error: {
      issues: [{ code: "custom" as const, path: [field], message }],
      name: "ZodError",
    },
  };
}
