import { APICallError } from "ai";

export function rejectedPrompt(error: unknown, prompt: string): string | undefined {
  return APICallError.isInstance(error) && error.statusCode === 403 ? prompt : undefined;
}
