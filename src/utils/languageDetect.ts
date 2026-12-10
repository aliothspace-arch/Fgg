export type SpokenLanguage = 'es' | 'en';

const SPANISH_DIACRITICS = /[áéíóúüñ¿¡]/i;
const ENGLISH_APOSTROPHE = /\b(?:i'm|i've|i'll|i'd|you're|you've|you'll|we're|they're|it's|that's|what's|where's|who's|don't|doesn't|didn't|can't|couldn't|won't|wouldn't|shouldn't|isn't|aren't|wasn't|weren't|let's)\b/i;

const SPANISH_WORDS = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'en', 'con',
  'por', 'para', 'sin', 'sobre', 'entre', 'hacia', 'desde', 'hasta', 'que', 'qué',
  'como', 'cómo', 'cuando', 'cuándo', 'donde', 'dónde', 'quien', 'quién', 'cual',
  'cuál', 'cuanto', 'cuánto', 'yo', 'tú', 'tu', 'usted', 'ustedes', 'nosotros',
  'ellos', 'ellas', 'mi', 'mis', 'su', 'sus', 'es', 'son', 'soy', 'eres', 'somos',
  'está', 'esta', 'están', 'estan', 'estoy', 'estamos', 'hay', 'tengo', 'tienes',
  'tiene', 'tenemos', 'tienen', 'quiero', 'quieres', 'quiere', 'puedo', 'puedes',
  'puede', 'podemos', 'hola', 'buenos', 'buenas', 'días', 'dias', 'tardes',
  'noches', 'gracias', 'perdón', 'perdon', 'disculpa', 'sí', 'si', 'claro',
  'bueno', 'bien', 'mal', 'muy', 'más', 'mas', 'pero', 'porque', 'porqué',
  'entonces', 'ahora', 'hoy', 'mañana', 'ayer', 'aquí', 'aqui', 'allí', 'alli',
  'esto', 'eso', 'todo', 'todos', 'nada', 'algo', 'alguien', 'nadie', 'casa',
  'trabajo', 'tiempo', 'cosa', 'cosas', 'señor', 'señora', 'amigo', 'amiga',
  'favor', 'vale', 'claro', 'verdad', 'creo', 'siento', 'necesito', 'ayuda',
  'dime', 'habla', 'hablar', 'escucha', 'traducir', 'cuéntame', 'puedes', 'sabes',
]);

const ENGLISH_WORDS = new Set([
  'the', 'a', 'an', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'without',
  'from', 'into', 'about', 'between', 'under', 'over', 'after', 'before',
  'that', 'this', 'these', 'those', 'which', 'what', 'when', 'where', 'who',
  'whom', 'whose', 'why', 'how', 'i', 'you', 'he', 'she', 'it', 'we', 'they',
  'my', 'your', 'his', 'her', 'its', 'our', 'their', 'is', 'are', 'am', 'was',
  'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'can', 'could', 'should', 'shall', 'may', 'might', 'must',
  'hello', 'hi', 'hey', 'good', 'morning', 'afternoon', 'evening', 'night',
  'thanks', 'thank', 'please', 'sorry', 'excuse', 'yes', 'yeah', 'yep', 'okay',
  'ok', 'well', 'very', 'much', 'many', 'more', 'most', 'but', 'and', 'or',
  'because', 'so', 'then', 'now', 'today', 'tomorrow', 'yesterday', 'here',
  'there', 'everything', 'nothing', 'something', 'anything', 'someone', 'anyone',
  'everyone', 'house', 'home', 'work', 'time', 'thing', 'things', 'friend',
  'want', 'need', 'think', 'know', 'feel', 'help', 'tell', 'speak', 'talk',
  'listen', 'translate', 'could', 'going', 'doing', 'trying', 'looking',
]);

/**
 * Classifies whether a spoken transcript snippet is Spanish ('es') or English ('en').
 * Returns null if there is insufficient lexical signal (e.g. punctuation or a shared proper noun).
 */
export function detectSpokenLanguage(
  text: string,
  fallback?: SpokenLanguage | null,
): SpokenLanguage | null {
  const cleaned = text.trim();
  if (!cleaned) return fallback ?? null;

  let esScore = 0;
  let enScore = 0;

  if (SPANISH_DIACRITICS.test(cleaned)) {
    esScore += 4;
  }
  if (ENGLISH_APOSTROPHE.test(cleaned)) {
    enScore += 4;
  }

  // English digraphs/patterns rarely seen in Spanish
  if (/\b(?:th(?:e|is|at|ey|ere|ink|ank)|wh(?:at|ere|en|y|o)|sh(?:e|ould)|ch(?:eck|ange))\b/i.test(cleaned)) {
    enScore += 1.5;
  }
  // Spanish endings / patterns
  if (/\b\w+(?:ción|sión|ando|iendo|mente)\b/i.test(cleaned)) {
    esScore += 2.5;
  }

  const tokens = cleaned
    .toLowerCase()
    .replace(/[.,!?;:"()[\]{}¿¡]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  for (const token of tokens) {
    if (SPANISH_WORDS.has(token)) {
      esScore += 2;
    }
    if (ENGLISH_WORDS.has(token)) {
      enScore += 2;
    }
  }

  if (esScore === 0 && enScore === 0) {
    return fallback ?? null;
  }
  if (esScore > enScore) return 'es';
  if (enScore > esScore) return 'en';
  return fallback ?? null;
}

/**
 * Given the detected input language, returns the opposite target translation language.
 */
export function getTargetLanguage(source: SpokenLanguage): SpokenLanguage {
  return source === 'es' ? 'en' : 'es';
}
