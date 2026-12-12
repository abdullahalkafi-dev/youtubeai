// Footage the client should know about before using it behind commentary (YouTube may limit or demonetise it).
// A clip is sensitive when the judge tagged violence/abuse/drugs in the frames, or the video's title names an assault, shooting, death...
// No imports on purpose: the website's result builder uses it too.
const TITLE_SENSITIVE = /\b(assault(ed|s)?|beat(ing|en|s)?|abus(e|ed|ive)|attack(ed|s)?|shoot(ing|s|out)|shot dead|stabb(ed|ing)|murder(ed)?|killed|autops(y|ies)|overdose|dead body|rape[ds]?|molest\w*)\b/i;
export const isSensitive = (c) => (c.judge?.problems || []).some((p) => p === 'graphic_violence_or_drugs' || p === 'violence_or_abuse') || TITLE_SENSITIVE.test(c.title || '');
