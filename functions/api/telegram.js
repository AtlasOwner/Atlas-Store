export async function onRequestPost(context) {
    const { request, env } = context;

    try {
        const update = await request.json();
        const BOT_TOKEN = env.TELEGRAM_BOT_TOKEN;
        const OWNER_ID = String(env.OWNER_TELEGRAM_ID || '');
        const SUPABASE_URL = 'https://awcmbonnfuiabaxevihg.supabase.co';
        const SUPABASE_SERVICE_KEY = env.SUPABASE_SERVICE_ROLE_KEY;

        async function tgSend(chatId, text, replyMarkup = undefined) {
            await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    text,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup: replyMarkup
                })
            });
        }

        async function tgEdit(chatId, messageId, text) {
            await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    message_id: messageId,
                    text,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true
                })
            });
        }

        async function sbQuery(path, method = 'GET', body = null) {
            const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
                method,
                headers: {
                    apikey: SUPABASE_SERVICE_KEY,
                    Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
                    'Content-Type': 'application/json',
                    Prefer: 'return=representation'
                },
                body: body ? JSON.stringify(body) : null
            });
            const txt = await res.text();
            return txt ? JSON.parse(txt) : [];
        }

        // 1. Обработка нажатий кнопок под заказами и отзывами
        if (update.callback_query) {
            const cb = update.callback_query;
            if (OWNER_ID && String(cb.from.id) !== OWNER_ID) {
                return new Response('Forbidden', { status: 403 });
            }

            // Модерация отзывов
            if (cb.data && cb.data.startsWith('rev:')) {
                const [, reviewId, action] = cb.data.split(':');
                const idNum = Number(reviewId);

                if (action === 'edithelp') {
                    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ callback_query_id: cb.id, text: 'Отправь команду /editreview' })
                    });
                    await tgSend(
                        cb.message.chat.id,
                        `✏️ Чтобы изменить текст отзыва <b>#${idNum}</b> и опубликовать его на сайт, отправь:\n<code>/editreview ${idNum} Исправленный текст отзыва</code>`
                    );
                    return new Response('OK', { status: 200 });
                }

                const newRevStatus = action === 'approve' ? 'approved' : 'rejected';
                const updatedRev = await sbQuery(`reviews?id=eq.${idNum}`, 'PATCH', { status: newRevStatus });
                await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        callback_query_id: cb.id,
                        text: newRevStatus === 'approved' ? 'Отзыв опубликован!' : 'Отзыв отклонён'
                    })
                });
                if (updatedRev.length) {
                    const r = updatedRev[0];
                    await tgEdit(
                        cb.message.chat.id,
                        cb.message.message_id,
                        `📝 <b>ОТЗЫВ #${r.id}</b>\n👤 ${r.author_name} (${r.product_title})\n💬 «${r.review_text}»\n\n📌 Статус: <b>${newRevStatus === 'approved' ? '✅ Опубликован на сайте' : '❌ Отклонён'}</b>`
                    );
                }
                return new Response('OK', { status: 200 });
            }

            // Статусы заказов
            if (cb.data && cb.data.startsWith('st:')) {
                const [, orderNumber, newStatus] = cb.data.split(':');
                const updated = await sbQuery(
                    `orders?order_number=eq.${encodeURIComponent(orderNumber)}`,
                    'PATCH',
                    { status: newStatus }
                );

                const statusNames = {
                    awaiting_payment: '⏳ Ожидание оплаты',
                    paid: '✅ Оплачен / Сборка',
                    in_transit: '🚗 Выехал / В пути',
                    delivered: '🏁 Приехали / Доставлен',
                    cancelled: '❌ Отменён (товары возвращены)'
                };

                if (newStatus === 'cancelled' && updated.length) {
                    const ord = updated[0];
                    for (const item of ord.items || []) {
                        const prods = await sbQuery(`products?id=eq.${item.id}&select=max_qty,status`);
                        if (prods.length) {
                            const nextQty = Number(prods[0].max_qty || 0) + Number(item.qty || 1);
                            const label = prods[0].status === 'in-stock' ? 'В наличии' : 'В пути';
                            await sbQuery(`products?id=eq.${item.id}`, 'PATCH', {
                                max_qty: nextQty,
                                status_label: label,
                                badge: label
                            });
                        }
                    }
                    if (ord.promo_code) {
                        await sbQuery(`promocodes?code=eq.${encodeURIComponent(ord.promo_code)}`, 'PATCH', { is_active: true });
                    }
                }

                await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        callback_query_id: cb.id,
                        text: `Статус обновлён: ${statusNames[newStatus] || newStatus}`
                    })
                });

                if (updated.length) {
                    const o = updated[0];
                    await tgEdit(
                        cb.message.chat.id,
                        cb.message.message_id,
                        `📦 <b>ЗАКАЗ ${o.order_number}</b>\n👤 ${o.customer_name} (${o.customer_phone})\n💰 ${o.grand_total} ₸ (${o.payment_method})\n\n📌 Новый статус: <b>${statusNames[newStatus] || newStatus}</b>`
                    );
                }
                return new Response('OK', { status: 200 });
            }
        }

        // 2. Обработка текстовых команд в чате
        const msg = update.message;
        if (!msg || !msg.text) return new Response('OK', { status: 200 });

        if (OWNER_ID && String(msg.from.id) !== OWNER_ID) {
            await tgSend(msg.chat.id, '⛔️ Доступ разрешён только владельцу магазина.');
            return new Response('OK', { status: 200 });
        }

        const text = msg.text.trim();
        const parts = text.split(/\s+/);
        const cmd = parts[0].toLowerCase();

        if (cmd === '/start' || cmd === '/help') {
            await tgSend(
                msg.chat.id,
                `🤖 <b>ATLAS STORE — Управление</b>\n\n` +
                `📋 <code>/list</code> — список товаров, цен и остатков\n` +
                `💰 <code>/price 5 8500</code> — изменить цену товара #5\n` +
                `📦 <code>/stock 5 0</code> — изменить остаток товара #5\n` +
                `🔄 <code>/status 1 instock</code> — статус (instock / transit)\n` +
                `🏷 <code>/badge 5 ХИТ, ЗИМА 26</code> — плашки через запятую\n` +
                `✏️ <code>/editreview 1 Текст</code> — изменить и одобрить отзыв\n` +
                `🎟 <code>/promo SALE10 10%</code> — создать промокод (добавь multi для многоразового)\n` +
                `🗑 <code>/delpromo SALE10</code> — удалить промокод`
            );
        } else if (cmd === '/list') {
            const products = await sbQuery('products?select=id,title,price,max_qty,status_label&order=id.asc');
            const lines = products.map(
                p => `<b>#${p.id}</b> ${p.title} — <b>${p.price} ₸</b> (${p.max_qty} шт., ${p.status_label})`
            );
            await tgSend(msg.chat.id, `📦 <b>Товары ATLAS STORE:</b>\n\n${lines.join('\n') || 'Список пуст'}`);
        } else if (cmd === '/price' && parts.length >= 3) {
            const id = Number(parts[1]);
            const price = Number(parts[2]);
            await sbQuery(`products?id=eq.${id}`, 'PATCH', { price });
            await tgSend(msg.chat.id, `✅ Цена товара <b>#${id}</b> обновлена: <b>${price} ₸</b>`);
        } else if (cmd === '/stock' && parts.length >= 3) {
            const id = Number(parts[1]);
            const qty = Number(parts[2]);
            const prods = await sbQuery(`products?id=eq.${id}&select=status`);
            const baseStatus = prods[0]?.status || 'in-stock';
            const label = qty <= 0 ? 'Распродано' : (baseStatus === 'in-stock' ? 'В наличии' : 'В пути');
            await sbQuery(`products?id=eq.${id}`, 'PATCH', {
                max_qty: qty,
                status_label: label,
                badge: label
            });
            await tgSend(msg.chat.id, `📦 Остаток товара <b>#${id}</b>: <b>${qty} шт.</b> (${label})`);
        } else if (cmd === '/status' && parts.length >= 3) {
            const id = Number(parts[1]);
            const mode = parts[2].toLowerCase();
            const isStock = mode === 'instock' || mode === 'stock' || mode === '1';
            const status = isStock ? 'in-stock' : 'in-transit';
            const label = isStock ? 'В наличии' : 'В пути';
            await sbQuery(`products?id=eq.${id}`, 'PATCH', {
                status,
                status_label: label,
                badge: label
            });
            await tgSend(msg.chat.id, `✅ Товар <b>#${id}</b> теперь: <b>${label}</b>`);
        } else if (cmd === '/badge' && parts.length >= 3) {
            const id = Number(parts[1]);
            const badgeText = text.replace(/^\/badge\s+\d+\s*/i, '').trim();
            await sbQuery(`products?id=eq.${id}`, 'PATCH', { badge: badgeText });
            await tgSend(msg.chat.id, `🏷 Плашки товара <b>#${id}</b> обновлены: <b>${badgeText}</b>`);
        } else if (cmd === '/editreview' && parts.length >= 3) {
            const idNum = Number(parts[1]);
            const newText = text.replace(/^\/editreview\s+\d+\s*/i, '').trim();
            const updatedRev = await sbQuery(`reviews?id=eq.${idNum}`, 'PATCH', {
                review_text: newText,
                status: 'approved'
            });
            if (updatedRev.length) {
                await tgSend(msg.chat.id, `✅ Отзыв <b>#${idNum}</b> изменён и опубликован:\n«${newText}»`);
            } else {
                await tgSend(msg.chat.id, `❌ Отзыв <b>#${idNum}</b> не найден.`);
            }
        } else if (cmd === '/promo' && parts.length >= 3) {
            const code = parts[1].toUpperCase();
            const rawVal = parts[2];
            const isMulti = (parts[3] || '').toLowerCase() === 'multi';
            const isPercent = rawVal.endsWith('%');
            const val = Number(rawVal.replace('%', ''));
            await fetch(`${SUPABASE_URL}/rest/v1/promocodes?on_conflict=code`, {
                method: 'POST',
                headers: {
                    apikey: SUPABASE_SERVICE_KEY,
                    Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
                    'Content-Type': 'application/json',
                    Prefer: 'resolution=merge-duplicates,return=representation'
                },
                body: JSON.stringify({
                    code,
                    discount_type: isPercent ? 'percent' : 'fixed',
                    discount_value: val,
                    is_active: true,
                    is_multi: isMulti
                })
            });
            await tgSend(
                msg.chat.id,
                `🎟 Промокод <b>${code}</b> активен (скидка ${rawVal}, ${isMulti ? 'многоразовый' : 'разовый — сгорит после 1 заказа'})`
            );
        } else if (cmd === '/delpromo' && parts.length >= 2) {
            const code = parts[1].toUpperCase();
            await sbQuery(`promocodes?code=eq.${code}`, 'DELETE');
            await tgSend(msg.chat.id, `🗑 Промокод <b>${code}</b> удалён.`);
        }

        return new Response('OK', { status: 200 });
    } catch (e) {
        return new Response('OK', { status: 200 });
    }
}
