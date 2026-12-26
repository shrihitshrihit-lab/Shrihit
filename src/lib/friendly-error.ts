const TECHNICAL_PATTERNS = [
  /exceed[_ ]cached[_ ]egress/i,
  /exceed[_ ].*quota/i,
  /service for this project is restricted/i,
  /jwt/i,
  /row-level security/i,
  /permission denied/i,
  /failed to fetch/i,
  /networkerror/i,
  /edge function/i,
];

export const friendlyErrorMessage = (
  error: unknown,
  fallback = "Something went wrong. Please try again.",
) => {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof error === "object" && error && "message" in error
          ? String((error as { message?: unknown }).message ?? "")
          : "";

  const message = raw.trim();
  if (!message) return fallback;

  if (/invalid login credentials|invalid credentials/i.test(message)) {
    return "Email or password is incorrect.";
  }

  if (TECHNICAL_PATTERNS.some((pattern) => pattern.test(message))) {
    return "The store is temporarily unavailable. Please try again in a few minutes.";
  }

  // Avoid leaking long backend/system messages to customers and staff.
  if (message.length > 140 || /[{[]/.test(message)) {
    return fallback;
  }

  return message;
};
