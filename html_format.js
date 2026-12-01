// ==========================================
// 🧾 تحويل وسوم HTML إلى تنسيق واتساب
// واتساب لا يعرض HTML، لذلك نحوّل الوسوم المعروفة إلى رموز التنسيق
// الأصلية (*عريض* _مائل_ ~مشطوب~ ```كود``` > اقتباس) ونحذف البقية.
// النص الذي لا يحتوي وسوماً يُرجَع كما هو تماماً.
// ==========================================

const HAS_HTML_RE = /<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|a|br|p|div|ul|ol|li|blockquote|span|tg-spoiler)\b[^>]*>/i;
const ANY_TAG_RE = /<\/?[a-z][a-z0-9-]*\b[^<>]*>/gi;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function decodeEntities(s) {
    return s.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e) => {
        if (e[0] === '#') {
            const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            try { return String.fromCodePoint(code); } catch { return m; }
        }
        return ENTITIES[e.toLowerCase()] ?? m;
    });
}

// يلفّ النص بالرمز مع إبقاء المسافات خارجه (واتساب لا يفعّل التنسيق مع مسافة ملاصقة للرمز)
function wrap(marker, inner) {
    const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
    const core = m[2];
    return core ? m[1] + marker + core + marker + m[3] : inner;
}

function stripTags(s) {
    return s.replace(ANY_TAG_RE, '');
}

function htmlToWhatsApp(input) {
    const text = String(input ?? '');
    if (!HAS_HTML_RE.test(text)) return text;

    const protectedBlocks = [];
    const keep = block => {
        protectedBlocks.push(block);
        return `\u0001${protectedBlocks.length - 1}\u0001`;
    };

    let out = text.replace(/\r\n?/g, '\n');

    // الكود أولاً: محتواه يُؤخذ كنص خام ولا تُطبَّق عليه بقية التحويلات
    out = out.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) =>
        keep('\n```\n' + decodeEntities(stripTags(inner)).replace(/^\n+|\n+$/g, '') + '\n```\n'));
    out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) =>
        keep('```' + decodeEntities(stripTags(inner)) + '```'));

    // الروابط: "النص (الرابط)" أو الرابط وحده إذا كان النص هو نفسه
    out = out.replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
        const label = stripTags(inner).trim();
        return !label || label === href ? href : `${label} (${href})`;
    });

    // التنسيقات (الداخلية تُعالَج قبل الخارجية بسبب التكرار المتداخل)
    for (let i = 0; i < 5; i++) {
        const before = out;
        out = out
            .replace(/<(b|strong)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => wrap('*', inner))
            .replace(/<(i|em)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => wrap('_', inner))
            .replace(/<(s|strike|del)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => wrap('~', inner))
            .replace(/<(u|ins|span|tg-spoiler)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => inner);
        if (out === before) break;
    }

    // القوائم والاقتباس والفقرات
    out = out.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) =>
        '\n' + stripTags(inner).trim().split('\n').map(l => '> ' + l).join('\n') + '\n');
    out = out.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => '\n• ' + stripTags(inner).trim());
    out = out.replace(/<br\s*\/?>/gi, '\n');
    out = out.replace(/<\/?(p|div|ul|ol)\b[^>]*>/gi, '\n');

    // حذف أي وسم متبقٍّ ثم فك الترميز
    out = stripTags(out);
    out = decodeEntities(out);

    // استرجاع الكود المحمي
    out = out.replace(/\u0001(\d+)\u0001/g, (_, i) => protectedBlocks[Number(i)]);

    return out.replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { htmlToWhatsApp, HAS_HTML_RE };
