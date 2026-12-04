/**
 * ATLAS STORE — Cloudflare Pages Function: /api/notify
 * Принимает заказ с сайта, сохраняет его начальный статус (если подключён KV ATLAS_ORDERS)
 * и отправляет уведомление в Telegram-бот с inline-кнопками управления + красной кнопкой отмены.
 */

const BOT_TOKEN = "9011948412:AAETNNjXkyeN-3CkCZrjnQ0aM8rN4-LYx3A";
const ADMIN_CHAT_ID = "7873590340";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost({ request, env }) {
  try {
    const body = await request.json();
    const token = env.TG_BOT_TOKEN || BOT_TOKEN;
    const chatId = env.TG_CHAT_ID || ADMIN_CHAT_ID;

    const orderCode = String(body.orderCode || "").trim().toUpperCase();
    const messageText = String(body.text || "").trim();

    if (!messageText) {
      return new Response(JSON.stringify({ ok: false, error: "Empty message" }), {
        status: 400,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
      });
    }

    // Сохраняем начальный статус в Cloudflare KV (если привязан биндинг ATLAS_ORDERS)
    if (orderCode && env.ATLAS_ORDERS) {
      const initialRecord = {
        code: orderCode,
        stage: 1,
        label: "Принят в обработку • Передан менеджеру",
        cancelled: false,
        orderData: body.orderData || null,
        updatedAt: new Date().toLocaleString("ru-RU", { timeZone: "Asia/Aqtobe" })
      };
      await env.ATLAS_ORDERS.put(`order:${orderCode}`, JSON.stringify(initialRecord), {
        expirationTtl: 60 * 60 * 24 * 30 // 30 дней
      });
    }

    const replyMarkup = orderCode
      ? {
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
        }
      : undefined;

    const tgRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: messageText,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      })
    });

    const tgData = await tgRes.json();
    return new Response(JSON.stringify({ ok: tgData.ok, result: tgData.result || null }), {
      status: tgData.ok ? 200 : 502,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), {
      status: 500,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
  }
}