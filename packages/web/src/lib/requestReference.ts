/**
 * A server failure (5xx) shows the request id the API returned in
 * X-Request-Id, so the user's report can be matched to the server log line.
 * Refusals (4xx) are left as they are: their message already explains them.
 */
export function withRequestReference(message: string, status: number, requestId: string | null | undefined): string {
  if (status < 500 || !requestId) return message;
  if (message.includes(requestId)) return message;
  return `${message} (رقم المرجع: ${requestId})`;
}
