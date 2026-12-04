/**
 * ATLAS STORE — Cloudflare Pages Function: /api/telegram
 * Глобальная синхронизация статусов между Telegram и сайтом БЕЗ Cloudflare KV!
 * Использует закреплённый реестр статусов в самом чате Telegram (getChat -> pinned_message),
 * поэтому статус моментально синхронизируется между любыми устройствами и странами.
 */

const BOT_TOKEN = "9011948412:AAETNNjXkyeN-3CkCZrjnQ0aM8rN4-LYx3A";
const ADMIN_CHAT_ID = "7873590340";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function buildOrderKeyboard(orderCode) {
  return {
    inline_keyboard: [
      [
        { text: "📦 Сборка заказа", callback_data: `st|${orderCode}|2|Сборка заказа на складе` },
        { text: "🛵 В пути", callback_data: `st|${orderCode}|3|Заказ в пути по Актобе` }
      ],
      [
        { text: "✅ Выдан / Доставлен", callback_data: `st|${orderCode}|4|Заказ успешно вручён` }
      ],
      [
        { text: "❌ Отменить заказ", callback_data: `st|${orderCode}|-1|Заказ отменён`, style: "danger" }
      ]
    ]
  };
}

function nowAqtobe() {
  return new Date().toLocaleString("ru-RU", {
    timeZone: "Asia/Aqtobe",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

async function callTg(token, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return res.json();
}

// Читает глобальный реестр статусов из закреплённого сообщения в чате бота
async function readGlobalStatusMap(token, chatId) {
  try {
    const chatRes = await callTg(token, "getChat", { chat_id: chatId });
    const pinned = chatRes?.result?.pinned_message;
    const rawText = pinned?.text || "";
    const markerIdx = rawText.indexOf("ATLAS_DB:");
    if (markerIdx !== -1) {
      const jsonStr = rawText.slice(markerIdx + "ATLAS_DB:".length).trim();
      const parsed = JSON.parse(jsonStr);
      if (parsed && typeof parsed === "object") {
        return { map: parsed, messageId: pinned.message_id };
      }
    }
  } catch (_) {}
  return { map: {}, messageId: null };
}

// Записывает обновлённый статус в глобальный закреплённый реестр Telegram
async function saveOrderStatusGlobal(token, chatId, orderCode, stage, label, cancelled = false) {
  const cleanCode = orderCode.toUpperCase();
  const record = {
    code: cleanCode,
    stage,
    label,
    cancelled,
    updatedAt: nowAqtobe()
  };

  const { map, messageId } = await readGlobalStatusMap(token, chatId);
  map[cleanCode] = record;

  // Оставляем последние 35 заказов, чтобы укладываться в лимит длины сообщения Telegram
  const keys = Object.keys(map);
  if (keys.length > 35) {
    keys.slice(0, keys.length - 35).forEach((oldKey) => delete map[oldKey]);
  }

  const dbText =
    `🗂 Реестр статусов ATLAS STORE (не удаляйте это закреплённое сообщение — оно синхронизирует сайт)\n` +
    `ATLAS_DB:${JSON.stringify(map)}`;

  if (messageId) {
    const editRes = await callTg(token, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: dbText
    });
    if (editRes.ok) return record;
  }

  // Если закреплённого сообщения ещё нет — создаём и закрепляем без звука
  const sentRes = await callTg(token, "sendMessage", {
    chat_id: chatId,
    text: dbText,
    disable_notification: true
  });
  if (sentRes?.result?.message_id) {
    await callTg(token, "pinChatMessage", {
      chat_id: chatId,
      message_id: sentRes.result.message_id,
      disable_notification: true
    });
  }

  return record;
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

// GET /api/telegram?code=ATL-XXXX — мгновенная проверка статуса с сайта
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const token = env.TG_BOT_TOKEN || BOT_TOKEN;
  const adminChatId = String(env.TG_CHAT_ID || ADMIN_CHAT_ID);
  const code = (url.searchParams.get("code") || "").trim().toUpperCase().replace(/^#/, "");

  // Одноразовая привязка Webhook через ?setupWebhook=1
  if (url.searchParams.get("setupWebhook") === "1") {
    const webhookUrl = `${url.origin}/api/telegram`;
    const hookRes = await callTg(token, "setWebhook", {
      url: webhookUrl,
      allowed_updates: ["message", "callback_query"]
    });
    return new Response(JSON.stringify({ webhookUrl, telegram: hookRes }, null, 2), {
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
  }

  if (!code) {
    return new Response(JSON.stringify({ ok: false, error: "Missing code" }), {
      status: 400,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
  }

  const { map } = await readGlobalStatusMap(token, adminChatId);
  const status = map[code] || null;

  return new Response(JSON.stringify({ ok: true, status }), {
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate"
    }
  });
}

// POST /api/telegram — обработка нажатий кнопок и команд в Telegram
export async function onRequestPost({ request, env }) {
  const token = env.TG_BOT_TOKEN || BOT_TOKEN;
  const adminChatId = String(env.TG_CHAT_ID || ADMIN_CHAT_ID);

  try {
    const update = await request.json();

    // 1. Обработка нажатий на inline-кнопки (📦 Сборка, 🛵 В пути, ✅ Выдан, ❌ Отменить заказ)
    if (update.callback_query) {
      const call = update.callback_query;
      const fromId = String(call.from?.id || "");
      if (fromId !== adminChatId) {
        await callTg(token, "answerCallbackQuery", {
          callback_query_id: call.id,
          text: "⛔ Нет доступа",
          show_alert: true
        });
        return new Response("OK");
      }

      const data = String(call.data || "");
      if (data.startsWith("st|")) {
        const [, orderCode, stageStr, label] = data.split("|");
        const stage = Number(stageStr);
        const cancelled = stage === -1;
        const rec = await saveOrderStatusGlobal(token, adminChatId, orderCode, stage, label, cancelled);

        const banner = `\n\n${cancelled ? "🔴" : "🟢"} Актуальный статус: ${rec.label} (${rec.updatedAt})`;
        const origText = String(call.message?.text || "")
          .split("\n\n🔴")[0]
          .split("\n\n🟢")[0];

        if (call.message?.chat?.id && call.message?.message_id) {
          await callTg(token, "editMessageText", {
            chat_id: call.message.chat.id,
            message_id: call.message.message_id,
            text: origText + banner,
            reply_markup: buildOrderKeyboard(orderCode)
          });
        }

        await callTg(token, "answerCallbackQuery", {
          callback_query_id: call.id,
          text: `Синхронизировано: #${orderCode} — ${label}`
        });
      }
      return new Response("OK");
    }

    // 2. Обработка текстовых команд (/status, /cancel, /info)
    if (update.message && update.message.text) {
      const chatId = String(update.message.chat.id);
      if (chatId !== adminChatId) {
        await callTg(token, "sendMessage", {
          chat_id: chatId,
          text: "⛔ Доступ запрещён. Это панель управления ATLAS STORE."
        });
        return new Response("OK");
      }

      const text = update.message.text.trim();

      if (/^\/(start|help)\b/i.test(text)) {
        await callTg(token, "sendMessage", {
          chat_id: chatId,
          parse_mode: "HTML",
          text:
            "🖤 <b>ATLAS STORE — Управление заказами</b>\n\n" +
            "• <code>/status ATL-XXXX Сборка заказа</code> — задать любой статус\n" +
            "• <code>/status ATL-XXXX В пути</code> — перевести в доставку\n" +
            "• <code>/cancel ATL-XXXX Причина</code> — отменить заказ\n" +
            "• <code>/info ATL-XXXX</code> — проверить статус заказа\n\n" +
            "Все изменения сразу синхронизируются с экраном отслеживания на сайте."
        });
        return new Response("OK");
      }

      const statusMatch = text.match(/^\/status(?:@\w+)?\s+#?(ATL-\d+)\s+(.+)$/i);
      if (statusMatch) {
        const orderCode = statusMatch[1].toUpperCase();
        const customLabel = statusMatch[2].trim();
        const lower = customLabel.toLowerCase();

        let stage = 2;
        let cancelled = false;
        if (/отмен|cancel|возврат/.test(lower)) {
          stage = -1;
          cancelled = true;
        } else if (/доставлен|выдан|вручен|завершен|готов/.test(lower)) {
          stage = 4;
        } else if (/пути|курьер|едет|выехал|доставк|яндекс/.test(lower)) {
          stage = 3;
        }

        const rec = await saveOrderStatusGlobal(token, adminChatId, orderCode, stage, customLabel, cancelled);
        await callTg(token, "sendMessage", {
          chat_id: chatId,
          parse_mode: "HTML",
          text: `${cancelled ? "🔴" : "🟢"} <b>Статус заказа #${orderCode} обновлён и синхронизирован с сайтом!</b>\n\nНовый статус: <b>${rec.label}</b>\nВремя: <code>${rec.updatedAt}</code>`,
          reply_markup: buildOrderKeyboard(orderCode)
        });
        return new Response("OK");
      }

      const cancelMatch = text.match(/^\/cancel(?:@\w+)?\s+#?(ATL-\d+)(?:\s+(.+))?$/i);
      if (cancelMatch) {
        const orderCode = cancelMatch[1].toUpperCase();
        const reason = (cancelMatch[2] || "Заказ отменён").trim();
        const label = cancelMatch[2] ? `Отменён: ${reason}` : "Заказ отменён";
        const rec = await saveOrderStatusGlobal(token, adminChatId, orderCode, -1, label, true);

        await callTg(token, "sendMessage", {
          chat_id: chatId,
          parse_mode: "HTML",
          text: `🔴 <b>Заказ #${orderCode} ОТМЕНЁН</b>\nПричина: ${reason}\nВремя: <code>${rec.updatedAt}</code>`
        });
        return new Response("OK");
      }

      const infoMatch = text.match(/^\/info(?:@\w+)?\s+#?(ATL-\d+)$/i);
      if (infoMatch) {
        const orderCode = infoMatch[1].toUpperCase();
        const { map } = await readGlobalStatusMap(token, adminChatId);
        const rec = map[orderCode];

        if (!rec) {
          await callTg(token, "sendMessage", {
            chat_id: chatId,
            parse_mode: "HTML",
            text: `ℹ️ По заказу <b>#${orderCode}</b> статус ещё не менялся (базовый: Заказ оформлен).`,
            reply_markup: buildOrderKeyboard(orderCode)
          });
        } else {
          await callTg(token, "sendMessage", {
            chat_id: chatId,
            parse_mode: "HTML",
            text: `📋 <b>Заказ #${orderCode}</b>\nСтатус: <b>${rec.label}</b>\nОбновлено: <code>${rec.updatedAt}</code>`,
            reply_markup: buildOrderKeyboard(orderCode)
          });
        }
        return new Response("OK");
      }
    }

    return new Response("OK");
  } catch (err) {
    return new Response("OK");
  }
}