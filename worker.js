export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        },
      });
    }

    if (request.method !== "POST") {
      return new Response("Proxy activo para Janitor AI (Gemma 4)", { status: 200 });
    }

    try {
      const authHeader = request.headers.get("Authorization") || "";
      const apiKey = authHeader.replace("Bearer ", "").trim();
      if (!apiKey) {
        return new Response(JSON.stringify({ error: { message: "Falta la API Key" } }), { status: 401 });
      }

      const body = await request.json();
      const model = body.model || "gemma-4-31b-it";
      const isStream = body.stream === true;

      const systemText = body.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");

      const chatMessages = body.messages.filter((m) => m.role !== "system");

      const contents = [];
      if (systemText) {
        contents.push({
          role: "user",
          parts: [{ text: "System Instructions:\n" + systemText }],
        });
        contents.push({
          role: "model",
          parts: [{ text: "Understood. I will follow these instructions." }],
        });
      }

      for (const m of chatMessages) {
        const role = m.role === "assistant" ? "model" : "user";
        if (contents.length > 0 && contents[contents.length - 1].role === role) {
          contents[contents.length - 1].parts[0].text += "\n\n" + m.content;
        } else {
          contents.push({
            role: role,
            parts: [{ text: m.content }],
          });
        }
      }

      const geminiBody = {
        contents: contents,
        generationConfig: {
          temperature: body.temperature ?? 0.9,
          maxOutputTokens: body.max_tokens || 8192,
        },
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
        ],
      };

      const action = isStream ? "streamGenerateContent?alt=sse" : "generateContent";
      const host = "generativelanguage" + ".googleapis.com";
      const path = "/v1beta/models/";
      const googleUrl = "https://" + host + path + model + ":" + action;

      const googleRes = await fetch(googleUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(geminiBody),
      });

      if (!googleRes.ok) {
        const errText = await googleRes.text();
        return new Response(errText, {
          status: googleRes.status,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }

      const extractCleanText = (candidate) => {
        const parts = candidate?.content?.parts || [];
        return parts
          .filter((p) => p.thought !== true && typeof p.text === "string")
          .map((p) => p.text)
          .join("");
      };

      if (isStream) {
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();

        (async () => {
          const reader = googleRes.body.getReader();
          let buffer = "";
          let sentAnyText = false;

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop();

              for (const line of lines) {
                if (line.startsWith("data: ")) {
                  try {
                    const data = JSON.parse(line.slice(6));
                    const text = extractCleanText(data.candidates?.[0]);
                    if (text) {
                      sentAnyText = true;
                      const chunk = {
                        choices: [{ delta: { content: text }, index: 0, finish_reason: null }],
                      };
                      await writer.write(encoder.encode("data: " + JSON.stringify(chunk) + "\n\n"));
                    }
                  } catch (e) {}
                }
              }
            }

            if (!sentAnyText) {
              const chunk = {
                choices: [{ delta: { content: "[Google bloqueó la respuesta por contenido o devolvió vacío]" }, index: 0, finish_reason: "stop" }],
              };
              await writer.write(encoder.encode("data: " + JSON.stringify(chunk) + "\n\n"));
            }

            await writer.write(encoder.encode("data: [DONE]\n\n"));
          } finally {
            await writer.close();
          }
        })();

        return new Response(readable, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Access-Control-Allow-Origin": "*",
          },
        });
      } else {
        const data = await googleRes.json();
        const text = extractCleanText(data.candidates?.[0]) || "[Google bloqueó la respuesta por contenido o devolvió vacío]";
        const openAiResponse = {
          choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop", index: 0 }],
        };
        return new Response(JSON.stringify(openAiResponse), {
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }
    } catch (error) {
      return new Response(JSON.stringify({ error: { message: error.message } }), {
        status: 500,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      });
    }
  },
};
