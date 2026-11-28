// 16_kgf_prepaid_automation/rich.js
/**
 * Telegram Rich Text Editor dialect & sendRichMessage Engine
 * Supports headings <h1>-<h6>, bordered/striped tables, collapsible <details>,
 * horizontal rules <hr/>, quotes, and footers with graceful fallback to standard HTML.
 */

const axios = require('axios');
const config = require('./config');

function rh(level, text) {
  const l = Math.min(6, Math.max(1, parseInt(level, 10)));
  return `<h${l}>${text}</h${l}>`;
}

function rp(text, align = '') {
  return align ? `<p align="${align}">${text}</p>` : `<p>${text}</p>`;
}

function rhr() {
  return '<hr/>';
}

function rfoot(text) {
  return `<footer>${text}</footer>`;
}

function rquote(text, cite = '') {
  return `<blockquote>${text}${cite ? `<cite>${cite}</cite>` : ''}</blockquote>`;
}

function rdetails(summary, inner, open = false) {
  return `<details${open ? ' open' : ''}><summary>${summary}</summary>${inner}</details>`;
}

function rtable(rows, header = null, caption = '', bordered = true, striped = true, compact = false, align = null) {
  const attrs = (bordered ? ' bordered' : '') + (striped ? ' striped' : '') + (compact ? ' compact' : '');
  const out = [`<table${attrs}>`];
  if (caption) out.push(`<caption>${caption}</caption>`);
  if (header && header.length > 0) {
    out.push('<tr>' + header.map(c => `<th>${c}</th>`).join('') + '</tr>');
  }
  for (const r of rows) {
    const cells = [];
    for (let i = 0; i < r.length; i++) {
      const a = (align && i < align.length && align[i]) ? ` align="${align[i]}"` : '';
      cells.append ? cells.append : cells.push(`<td${a}>${r[i]}</td>`);
    }
    out.push('<tr>' + cells.join('') + '</tr>');
  }
  out.push('</table>');
  return out.join('');
}

function rdoc(...parts) {
  return parts.filter(Boolean).join('');
}

/**
 * Sends formatted Telegram HTML message directly (with <pre> tables & blockquotes),
 * avoiding wasted round-trips to non-existent /sendRichMessage endpoints.
 */
async function sendRichMessage(chatId, richHtml, fallbackHtml, replyMarkup = null) {
  const token = config.BOT_TOKEN;
  const fallbackUrl = `https://api.telegram.org/bot${token}/sendMessage`;
  const textToSend = fallbackHtml || richHtml || '';
  const fbPayload = {
    chat_id: chatId,
    text: textToSend,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (replyMarkup) {
    fbPayload.reply_markup = replyMarkup.reply_markup || replyMarkup;
  }

  const fbRes = await axios.post(fallbackUrl, fbPayload, { timeout: 10000 });
  return fbRes.data ? fbRes.data.result : null;
}

/**
 * Deletes the old card (if messageId provided) and sends the new Rich card,
 * providing smooth, in-place dashboard switching.
 */
async function sendOrReplaceRichMessage(chatId, messageId, richHtml, fallbackHtml, replyMarkup = null) {
  if (messageId) {
    const token = config.BOT_TOKEN;
    try {
      await axios.post(`https://api.telegram.org/bot${token}/deleteMessage`, {
        chat_id: chatId,
        message_id: messageId
      });
    } catch (e) {
      // Ignore delete failure (e.g. message too old)
    }
  }
  return sendRichMessage(chatId, richHtml, fallbackHtml, replyMarkup);
}

module.exports = {
  rh,
  rp,
  rhr,
  rfoot,
  rquote,
  rdetails,
  rtable,
  rdoc,
  sendRichMessage,
  sendOrReplaceRichMessage
};
