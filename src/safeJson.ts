export async function parseJsonResponse<T = any>(res: Response): Promise<T> {
  const text = await res.text();
  if (!text.trim()) {
    if (!res.ok) {
      throw new Error(`Request failed (HTTP ${res.status}).`);
    }
    return {} as T;
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    const trimmed = text.trimStart();
    if (trimmed.startsWith("<")) {
      throw new Error(
        `Backend API returned HTML instead of JSON (HTTP ${res.status}). Please ensure the server is running and reload the page.`
      );
    }
    throw new Error(`Invalid server response (HTTP ${res.status}).`);
  }
}
