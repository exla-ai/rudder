const MAX_MESSAGE_KIB = 64;
const encoder = new TextEncoder();

export function chatMessageSizeError(text: string): string | null {
  if (encoder.encode(text).byteLength <= MAX_MESSAGE_KIB * 1024) return null;
  return `Message exceeds ${MAX_MESSAGE_KIB} KB. Shorten it or attach the extra text as a file.`;
}
