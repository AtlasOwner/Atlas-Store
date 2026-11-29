/**
 * Cloudflare Pages Function: Telegram AI Developer для Atlas Store
 * Маршрут: /api/ai
 * Изолирован от /api/telegram.js и /api/notify.js
 */

const REPO_OWNER = "AtlasOwner";
const REPO_NAME = "Atlas-Store";
const BASE_BRANCH = "main";
const ALLOWED_FILES = ["index.html"]; // Белый список файлов, доступных ИИ для чтения и правки
const GEMINI_MODEL = "gemini-2.5-pro"; // Оптимально для анализа и генерации HTML/CSS/JS

export async function onRequestGet() {
  return new Response(
    JSON.stringify({ ok: true, service: "Atlas Store AI Developer" }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

export async function onRequestPost(context) {
  const { request, env } = context;

  // Используем отдельный токен для AI-бота, если он задан, иначе основной TELEGRAM_BOT_TOKEN
  const botToken = env.AI_TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN;

  if (!botToken || !env.OWNER_TELEGRAM_ID || !env.GEMINI_API_KEY || !env.GITHUB_TOKEN) {
    return new Response("Missing required environment variables", { status: 500 });
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  // Обрабатываем текстовые сообщения и нажатия inline-кнопок
  const message = update.message;
  const callbackQuery = update.callback_query;

  if (!message && !callbackQuery) {
    return new Response("OK", { status: 200 });
  }

  const fromId = String(message?.from?.id || callbackQuery?.from?.id || "");
  const chatId = String(message?.chat?.id || callbackQuery?.message?.chat?.id || "");

  // Строгая проверка владельца по OWNER_TELEGRAM_ID
  if (fromId !== String(env.OWNER_TELEGRAM_ID).trim()) {
    if (chatId) {
      context.waitUntil(
        sendTelegramMessage(botToken, chatId, "⛔ Доступ запрещен. Бот работает только для владельца Atlas Store.")
      );
    }
    return new Response("Forbidden", { status: 200 });
  }

  // Обработка нажатий кнопок подтверждения
  if (callbackQuery) {
    context.waitUntil(handleCallbackQuery(env, botToken, callbackQuery));
    return new Response("OK", { status: 200 });
  }

  const text = (message.text || "").trim();
  if (!text) {
    return new Response("OK", { status: 200 });
  }

  // Передаем обработку в фон через waitUntil, чтобы Telegram сразу получил 200 OK
  context.waitUntil(handleUserMessage(env, botToken, chatId, text));

  return new Response("OK", { status: 200 });
}

/**
 * Маршрутизация команд и свободных промптов
 */
async function handleUserMessage(env, botToken, chatId, text) {
  try {
    const session = await getSession(env, chatId);

    if (text.startsWith("/start")) {
      await sendTelegramMessage(
        botToken,
        chatId,
        [
          "👨‍💻 *Atlas Store AI Developer готов к работе*",
          "",
          "Просто напиши задачу обычным текстом, например:",
          "• _«Сделай кнопку каталога более современной»_",
          "• _«Добавь плавную анимацию появления карточек товаров»_",
          "",
          "*Как я работаю:*",
          "1. Читаю актуальный `index.html` из `AtlasOwner/Atlas-Store`.",
          "2. Создаю отдельную ветку и вношу правки (ветка `main` не затрагивается).",
          "3. Жду сборку Preview на Cloudflare Pages и присылаю ссылку.",
          "4. Принимаю твои уточнения в эту же ветку.",
          "5. Публикую в `main` только после твоего подтверждения.",
          "",
          "*Команды:*",
          "/status — состояние текущей задачи",
          "/preview — ссылка на последний Preview",
          "/publish — опубликовать изменения на боевой сайт (`main`)",
          "/cancel — отменить текущую задачу и удалить черновик",
        ].join("\n")
      );
      return;
    }

    if (text.startsWith("/status")) {
      if (!session || session.status === "idle") {
        await sendTelegramMessage(botToken, chatId, "💤 Активных задач нет. Напиши, что нужно изменить на сайте.");
        return;
      }
      await sendTelegramMessage(
        botToken,
        chatId,
        [
          `📊 *Статус:* ${escapeMarkdown(session.status)}`,
          `🌿 *Ветка:* \`${session.branch_name || "—"}\``,
          `🔗 *Preview:* ${session.preview_url || "ожидается"}`,
          `📝 *Последний запрос:* ${escapeMarkdown(session.last_prompt || "—")}`,
        ].join("\n")
      );
      return;
    }

    if (text.startsWith("/preview")) {
      if (!session?.preview_url) {
        await sendTelegramMessage(botToken, chatId, "🔗 Активной ссылки на Preview пока нет. Сначала отправь задачу на изменение сайта.");
        return;
      }
      await sendTelegramMessage(
        botToken,
        chatId,
        `👀 *Последний Preview Deployment:*\n${session.preview_url}\n\nЕсли всё устраивает — нажми /publish`
      );
      return;
    }

    if (text.startsWith("/cancel")) {
      if (!session || !session.branch_name) {
        await saveSession(env, chatId, { status: "idle", branch_name: null, preview_url: null, pending_publish: false });
        await sendTelegramMessage(botToken, chatId, "✅ Состояние сброшено.");
        return;
      }
      const oldBranch = session.branch_name;
      await deleteGitHubBranch(env.GITHUB_TOKEN, oldBranch).catch(() => {});
      await saveSession(env, chatId, {
        status: "idle",
        branch_name: null,
        preview_url: null,
        last_prompt: null,
        pending_publish: false,
      });
      await sendTelegramMessage(
        botToken,
        chatId,
        `🗑 Задача отменена, черновая ветка \`${oldBranch}\` удалена. Боевой сайт \`main\` не затронут.`
      );
      return;
    }

    if (text.startsWith("/publish")) {
      if (!session?.branch_name) {
        await sendTelegramMessage(botToken, chatId, "⚠️ Нет подготовленных изменений для публикации. Сначала отправь задачу боту.");
        return;
      }

      await saveSession(env, chatId, { ...session, pending_publish: true });
      await sendTelegramMessageWithButtons(
        botToken,
        chatId,
        [
          "🚀 *Подтверждение публикации в production*",
          "",
          `Ветка: \`${session.branch_name}\``,
          `Preview: ${session.preview_url || "—"}`,
          "",
          "Изменения будут влиты в `main` и сразу появятся на *atlasaktobe.store*. Подтверждаешь?",
        ].join("\n"),
        [
          [
            { text: "✅ Да, опубликовать в main", callback_data: "confirm_publish" },
            { text: "❌ Отмена", callback_data: "abort_publish" },
          ],
        ]
      );
      return;
    }

    // Обычное сообщение — запуск генерации или итеративной доработки
    await processCodeChangeRequest(env, botToken, chatId, text, session);
  } catch (err) {
    await sendTelegramMessage(
      botToken,
      chatId,
      `❌ Произошла ошибка при обработке запроса:\n\`${escapeMarkdown(err.message || "Unknown error")}\``
    );
  }
}

/**
 * Обработка inline-кнопок подтверждения публикации
 */
async function handleCallbackQuery(env, botToken, callbackQuery) {
  const chatId = String(callbackQuery.message.chat.id);
  const data = callbackQuery.data;

  await answerCallbackQuery(botToken, callbackQuery.id);

  const session = await getSession(env, chatId);

  if (data === "abort_publish") {
    if (session) {
      await saveSession(env, chatId, { ...session, pending_publish: false });
    }
    await sendTelegramMessage(botToken, chatId, "⏸ Публикация отменена. Черновая ветка сохранена — можешь продолжить правки.");
    return;
  }

  if (data === "confirm_publish") {
    if (!session?.branch_name || !session?.pending_publish) {
      await sendTelegramMessage(botToken, chatId, "⚠️ Запрос на публикацию устарел или ветка не найдена. Вызови /publish заново.");
      return;
    }

    try {
      await sendTelegramMessage(botToken, chatId, `⏳ Вливаю \`${session.branch_name}\` в \`${BASE_BRANCH}\`...`);

      const mergeResult = await mergeBranchToMain(
        env.GITHUB_TOKEN,
        session.branch_name,
        `AI Update: ${session.last_prompt || "Storefront improvements"}`
      );

      // Удаляем временную ветку после успешного мержа
      await deleteGitHubBranch(env.GITHUB_TOKEN, session.branch_name).catch(() => {});

      await saveSession(env, chatId, {
        status: "idle",
        branch_name: null,
        preview_url: null,
        last_prompt: null,
        pending_publish: false,
      });

      await sendTelegramMessage(
        botToken,
        chatId,
        [
          "🎉 *Изменения успешно опубликованы в `main`!*",
          `Коммит: \`${mergeResult.sha.slice(0, 7)}\``,
          "",
          "Cloudflare Pages автоматически обновит основной домен в течение 30–60 секунд.",
        ].join("\n")
      );
    } catch (err) {
      await sendTelegramMessage(
        botToken,
        chatId,
        `❌ Ошибка при публикации в \`main\`:\n\`${escapeMarkdown(err.message)}\``
      );
    }
  }
}

/**
 * Основной пайплайн: GitHub -> Gemini -> Новая/существующая ветка -> Cloudflare Preview
 */
async function processCodeChangeRequest(env, botToken, chatId, userPrompt, existingSession) {
  const isIteration = Boolean(existingSession?.branch_name && existingSession.status !== "idle");
  const targetBranch = isIteration
    ? existingSession.branch_name
    : `ai-dev-${Date.now()}`;

  await saveSession(env, chatId, {
    status: "analyzing",
    branch_name: targetBranch,
    preview_url: existingSession?.preview_url || null,
    last_prompt: userPrompt,
    pending_publish: false,
  });

  await sendTelegramMessage(
    botToken,
    chatId,
    isIteration
      ? `🔄 Принял правки! Дорабатываю текущую ветку \`${targetBranch}\`...`
      : `🧠 Анализирую код \`index.html\` и готовлю изменения в новой ветке \`${targetBranch}\`...`
  );

  // 1. Читаем актуальный файл из рабочей ветки (если итерация) или из main
  const sourceRef = isIteration ? targetBranch : BASE_BRANCH;
  const fileData = await getGitHubFile(env.GITHUB_TOKEN, "index.html", sourceRef);

  // 2. Отправляем код и задачу в Gemini
  const aiResult = await generateUpdatedCodeWithGemini(
    env.GEMINI_API_KEY,
    fileData.content,
    userPrompt,
    isIteration
  );

  if (!aiResult.html || !aiResult.html.includes("</html>")) {
    throw new Error("Gemini вернул неполный HTML-документ. Попробуй переформулировать задачу.");
  }

  // 3. Если ветка новая — ответвляемся от main
  if (!isIteration) {
    const mainSha = await getBranchHeadSha(env.GITHUB_TOKEN, BASE_BRANCH);
    await createGitHubBranch(env.GITHUB_TOKEN, targetBranch, mainSha);
  }

  // 4. Коммитим обновленный index.html в изолированную ветку
  const commitRes = await updateGitHubFile(
    env.GITHUB_TOKEN,
    "index.html",
    aiResult.html,
    fileData.sha,
    targetBranch,
    `feat(ai): ${userPrompt.slice(0, 60)}`
  );

  const commitSha = commitRes.commit.sha;

  await saveSession(env, chatId, {
    status: "building_preview",
    branch_name: targetBranch,
    preview_url: existingSession?.preview_url || null,
    last_prompt: userPrompt,
    pending_publish: false,
  });

  await sendTelegramMessage(
    botToken,
    chatId,
    [
      "📦 *Изменения сохранены в GitHub!*",
      `Что сделано: ${escapeMarkdown(aiResult.summary)}`,
      "",
      "⏳ Ожидаю сборку Preview Deployment от Cloudflare Pages (обычно 15–40 сек)...",
    ].join("\n")
  );

  // 5. Ждем Preview Deployment от Cloudflare Pages через GitHub Deployments / Check Runs API
  const previewUrl = await waitForCloudflarePreview(env.GITHUB_TOKEN, commitSha, targetBranch);

  await saveSession(env, chatId, {
    status: "awaiting_review",
    branch_name: targetBranch,
    preview_url: previewUrl,
    last_prompt: userPrompt,
    pending_publish: false,
  });

  await sendTelegramMessage(
    botToken,
    chatId,
    [
      "✅ *Preview готов!*",
      `🔗 *Ссылка для проверки:* ${previewUrl}`,
      `🌿 *Ветка:* \`${targetBranch}\``,
      "",
      "*Что дальше?*",
      "• Если нужны правки — просто напиши следующим сообщением, что поправить.",
      "• Если всё идеально — нажми /publish для выкатки на основной сайт.",
      "• Чтобы отменить изменения — нажми /cancel.",
    ].join("\n")
  );
}

/* ============================================================================
 * GOOGLE GEMINI API
 * ========================================================================== */

async function generateUpdatedCodeWithGemini(apiKey, currentHtml, userPrompt, isIteration) {
  const systemInstruction = [
    "Ты — Senior Frontend-разработчик интернет-магазина streetwear-одежды Atlas Store (atlasaktobe.store).",
    "Твоя задача — аккуратно модифицировать переданный код index.html строго по запросу владельца.",
    "КРИТИЧЕСКИЕ ПРАВИЛА:",
    "1. Сохраняй 100% существующей бизнес-логики: корзину, интеграцию с Supabase, оформление заказа через WhatsApp (Kaspi/Freedom/Halyk), 2ГИС адреса, промокоды, SEO Schema.org разметку и ID/классы элементов, привязанные к JS.",
    "2. Никогда не удаляй скрипты аналитики, конфигурации Supabase или обработчики событий без прямого указания.",
    "3. Сохраняй темную минималистичную эстетику магазина, если не сказано иное.",
    "4. Верни ответ СТРОГО в формате JSON без markdown-оберток вокруг JSON: {\"summary\": \"краткое описание изменений на русском (1-2 предложения)\", \"html\": \"полный готовый код index.html\"}.",
    "5. Поле html должно содержать полный рабочий файл от <!DOCTYPE html> до </html> без сокращений и комментариев вида '...остальной код...'.",
  ].join("\n");

  const userMessage = [
    isIteration
      ? "Это итеративная доработка уже измененной версии сайта. Внеси новые правки поверх текущего кода."
      : "Это новая задача на изменение актуального кода с production.",
    `ЗАДАЧА ВЛАДЕЛЬЦА: ${userPrompt}`,
    "",
    "ТЕКУЩИЙ КОД index.html:",
    currentHtml,
  ].join("\n");

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts: [{ text: userMessage }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: "application/json",
        },
      }),
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Gemini API HTTP ${response.status}: ${errText.slice(0, 200)}`);
  }

  const data = await response.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!rawText) {
    throw new Error("Gemini не вернул текстовый ответ (возможно, сработал фильтр безопасности или лимит квоты).");
  }

  try {
    const parsed = JSON.parse(rawText);
    return {
      summary: parsed.summary || "Изменения внесены в index.html",
      html: parsed.html || "",
    };
  } catch {
    throw new Error("Не удалось распарсить JSON-ответ от Gemini.");
  }
}

/* ============================================================================
 * GITHUB REST API
 * ========================================================================== */

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "AtlasStore-AI-Developer",
    "Content-Type": "application/json",
  };
}

async function getBranchHeadSha(token, branch) {
  const res = await fetch(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers: githubHeaders(token) }
  );
  if (!res.ok) {
    throw new Error(`Не удалось получить ветку ${branch} (HTTP ${res.status})`);
  }
  const data = await res.json();
  return data.object.sha;
}

async function createGitHubBranch(token, newBranch, baseSha) {
  const res = await fetch(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/git/refs`,
    {
      method: "POST",
      headers: githubHeaders(token),
      body: JSON.stringify({
        ref: `refs/heads/${newBranch}`,
        sha: baseSha,
      }),
    }
  );
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Не удалось создать ветку ${newBranch}: ${err.slice(0, 150)}`);
  }
  return res.json();
}

async function deleteGitHubBranch(token, branch) {
  if (branch === BASE_BRANCH) return; // Защита от удаления main
  await fetch(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/git/refs/heads/${encodeURIComponent(branch)}`,
    { method: "DELETE", headers: githubHeaders(token) }
  );
}

async function getGitHubFile(token, path, ref) {
  if (!ALLOWED_FILES.includes(path)) {
    throw new Error(`Доступ к файлу ${path} запрещен политикой безопасности.`);
  }

  const res = await fetch(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}?ref=${encodeURIComponent(ref)}`,
    { headers: githubHeaders(token) }
  );
  if (!res.ok) {
    throw new Error(`Не удалось прочитать ${path} из ветки ${ref} (HTTP ${res.status})`);
  }
  const data = await res.json();
  return {
    sha: data.sha,
    content: decodeBase64Utf8(data.content),
  };
}

async function updateGitHubFile(token, path, newContent, fileSha, branch, commitMessage) {
  if (!ALLOWED_FILES.includes(path)) {
    throw new Error(`Запись в файл ${path} запрещена.`);
  }
  if (branch === BASE_BRANCH) {
    throw new Error("Прямая запись в ветку main заблокирована.");
  }

  const res = await fetch(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`,
    {
      method: "PUT",
      headers: githubHeaders(token),
      body: JSON.stringify({
        message: commitMessage,
        content: encodeBase64Utf8(newContent),
        sha: fileSha,
        branch: branch,
      }),
    }
  );

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Ошибка коммита в GitHub (HTTP ${res.status}): ${err.slice(0, 150)}`);
  }
  return res.json();
}

async function mergeBranchToMain(token, headBranch, commitMessage) {
  const res = await fetch(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/merges`,
    {
      method: "POST",
      headers: githubHeaders(token),
      body: JSON.stringify({
        base: BASE_BRANCH,
        head: headBranch,
        commit_message: commitMessage,
      }),
    }
  );
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Ошибка слияния в main (HTTP ${res.status}): ${err.slice(0, 150)}`);
  }
  return res.json();
}

/**
 * Ожидание автоматического Preview Deployment от Cloudflare Pages через GitHub API
 */
async function waitForCloudflarePreview(token, commitSha, branchName) {
  const maxAttempts = 12; // 12 * 4 сек = до 48 секунд ожидания
  const delayMs = 4000;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await sleep(delayMs);

    // 1. Проверяем GitHub Deployments API (Cloudflare Pages создает deployment с environment_url)
    const depRes = await fetch(
      `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/deployments?sha=${commitSha}`,
      { headers: githubHeaders(token) }
    );

    if (depRes.ok) {
      const deployments = await depRes.json();
      for (const dep of deployments) {
        const statusRes = await fetch(
          `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/deployments/${dep.id}/statuses`,
          { headers: githubHeaders(token) }
        );
        if (statusRes.ok) {
          const statuses = await statusRes.json();
          const successStatus = statuses.find((s) => s.state === "success" && s.environment_url);
          if (successStatus) {
            return successStatus.environment_url;
          }
        }
      }
    }

    // 2. Резервная проверка через GitHub Check Runs (Cloudflare Pages check run содержит ссылку на preview)
    const checkRes = await fetch(
      `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/commits/${commitSha}/check-runs`,
      { headers: githubHeaders(token) }
    );

    if (checkRes.ok) {
      const checkData = await checkRes.json();
      const cfCheck = (checkData.check_runs || []).find(
        (c) => c.name.toLowerCase().includes("cloudflare") && c.status === "completed"
      );
      if (cfCheck) {
        const match = (cfCheck.output?.summary || "").match(/https:\/\/[a-z0-9-]+\.pages\.dev/i);
        if (match) return match[0];
        if (cfCheck.details_url?.includes(".pages.dev")) return cfCheck.details_url;
      }
    }
  }

  // Fallback-ссылка ветки Cloudflare Pages, если сборка затянулась дольше 48 сек
  const safeBranchSubdomain = branchName.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return `https://${safeBranchSubdomain}.atlas-store.pages.dev (сборка ещё завершается, обнови страницу через 10 сек)`;
}

/* ============================================================================
 * SUPABASE STATE STORAGE (REST API)
 * ========================================================================== */

async function getSession(env, chatId) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;

  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/ai_dev_sessions?chat_id=eq.${encodeURIComponent(chatId)}&select=*`,
    {
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
    }
  );

  if (!res.ok) return null;
  const rows = await res.json();
  return rows[0] || null;
}

async function saveSession(env, chatId, payload) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return;

  await fetch(`${env.SUPABASE_URL}/rest/v1/ai_dev_sessions`, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates",
    },
    body: JSON.stringify({
      chat_id: String(chatId),
      ...payload,
      updated_at: new Date().toISOString(),
    }),
  });
}

/* ============================================================================
 * TELEGRAM BOT API & UTILS
 * ========================================================================== */

async function sendTelegramMessage(token, chatId, text) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text,
      parse_mode: "Markdown",
      disable_web_page_preview: true,
    }),
  });
}

async function sendTelegramMessageWithButtons(token, chatId, text, inlineKeyboard) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text,
      parse_mode: "Markdown",
      reply_markup: { inline_keyboard: inlineKeyboard },
    }),
  });
}

async function answerCallbackQuery(token, callbackQueryId) {
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackQueryId }),
  });
}

function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64Utf8(base64) {
  const clean = base64.replace(/\s/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function escapeMarkdown(text) {
  return String(text || "").replace(/([_*`\[])/g, "\\$1");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
