const htmlCharacters: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export const htmlTextOf = (text: string) => text.replace(/[&<>"']/g, (character) => htmlCharacters[character] ?? '')
