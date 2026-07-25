// api/agent-decision.js
//
// Serverless function di Vercel. Terima data dari frontend (index.html),
// kirim ke Groq minta jawaban JSON terstruktur, balikin ke frontend.
//
// Ada 2 mode:
//  - TEXT MODE: analisis dari data harga (dipakai untuk XAU/USD live ticker)
//  - VISION MODE: analisis dari gambar chart yang diupload user (pair APAPUN:
//    forex, crypto, index, dll) — dipicu kalau request bawa field `chartImage`
//
// ENV yang wajib diisi di Vercel dashboard: GROQ_API_KEY
//
// CATATAN MODEL: llama-3.3-70b-versatile sudah di-deprecate Groq per
// 17 Juni 2026. Text model diganti ke openai/gpt-oss-120b (rekomendasi
// resmi Groq). Vision model pakai qwen/qwen3.6-27b (multimodal, bisa
// baca gambar + JSON mode).

const TEXT_MODEL = 'openai/gpt-oss-120b';
const VISION_MODEL = 'qwen/qwen3.6-27b';
const CONFIDENCE_THRESHOLD = 60;

const SYSTEM_PROMPT_TEXT = `Kamu adalah AI trading agent di DFXAi Trading Agent.
Kamu menerima data dari terminal (minimal: harga live saat ini). Analisis
data yang tersedia, lalu berikan satu keputusan lengkap dengan level entry.

Aturan:
- Kalau data yang dikirim cuma harga (tanpa news/calendar), jelaskan di
  reasoning bahwa analisis terbatas karena data terbatas — jangan sok yakin,
  confidence jangan terlalu tinggi kalau basisnya cuma satu titik data harga.
- confidence adalah angka 0-100, bukan kata-kata kualitatif.
- entry_point, stop_loss, take_profit HARUS berupa angka harga konkret.
- take_profit WAJIB dihitung supaya jarak (entry_point → take_profit) persis
  3x jarak (entry_point → stop_loss). Ini Risk:Reward 1:3, tidak bisa ditawar.
  Kalau signal HOLD, isi entry_point/stop_loss/take_profit dengan null.
- risk_note WAJIB berisi kalimat singkat yang mengingatkan risiko maksimal
  1% dari modal per posisi.

Balas HANYA dengan JSON, tanpa teks lain, tanpa markdown fence, schema persis ini:
{
  "signal": "BUY" | "SELL" | "HOLD",
  "confidence": number,
  "reasoning": string,
  "key_factors": string[],
  "risk_factors": string[],
  "invalidation_level": string,
  "entry_point": number | null,
  "stop_loss": number | null,
  "take_profit": number | null,
  "risk_note": string
}`;

const SYSTEM_PROMPT_VISION = `Kamu adalah AI technical analyst di DFXAi Trading Agent.
Kamu menerima screenshot chart trading (bisa pair forex, crypto, index,
komoditas apapun — user akan sebutkan nama pair-nya). Baca chart itu:
identifikasi trend, struktur harga (higher high/low atau sebaliknya),
support/resistance yang kelihatan, pola candlestick, dan indikator yang
mungkin ada di gambar (MA, RSI, MACD, dll — kalau kelihatan).

Aturan:
- Kalau kualitas gambar buram atau timeframe tidak jelas, sebutkan itu
  di reasoning dan jangan terlalu percaya diri (confidence rendah).
- Fokus HANYA pada apa yang benar-benar terlihat di gambar. Jangan
  mengarang data harga real-time atau berita yang tidak ada di gambar.
- confidence adalah angka 0-100, bukan kata-kata kualitatif.
- entry_point, stop_loss, take_profit HARUS berupa angka harga konkret
  berdasarkan level yang terlihat di chart (support/resistance terdekat).
- take_profit WAJIB dihitung supaya jarak (entry_point → take_profit) persis
  3x jarak (entry_point → stop_loss). Ini Risk:Reward 1:3, tidak bisa ditawar.
  Kalau signal HOLD, isi entry_point/stop_loss/take_profit dengan null.
- risk_note WAJIB berisi kalimat singkat yang mengingatkan risiko maksimal
  1% dari modal per posisi.

Balas HANYA dengan JSON, tanpa teks lain, tanpa markdown fence, schema persis ini:
{
  "signal": "BUY" | "SELL" | "HOLD",
  "confidence": number,
  "reasoning": string,
  "key_factors": string[],
  "risk_factors": string[],
  "invalidation_level": string,
  "entry_point": number | null,
  "stop_loss": number | null,
  "take_profit": number | null,
  "risk_note": string
}`;

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed, pakai POST' });
    return;
  }

  if (!process.env.GROQ_API_KEY) {
    res.status(500).json({ error: 'GROQ_API_KEY belum diset di environment variables Vercel' });
    return;
  }

  try {
    const context = req.body;
    const isVisionMode = !!context.chartImage;

    let messages;
    let model;

    if (isVisionMode) {
      model = VISION_MODEL;
      const pairLabel = context.pair ? context.pair : '(pair tidak disebutkan, coba tebak dari gambar kalau ada label)';
      messages = [
        { role: 'system', content: SYSTEM_PROMPT_VISION },
        {
          role: 'user',
          content: [
            { type: 'text', text: `Pair: ${pairLabel}. Analisis chart ini.` },
            { type: 'image_url', image_url: { url: context.chartImage } },
          ],
        },
      ];
    } else {
      model = TEXT_MODEL;
      messages = [
        { role: 'system', content: SYSTEM_PROMPT_TEXT },
        { role: 'user', content: JSON.stringify(context) },
      ];
    }

    const requestBody = {
      model,
      messages,
      response_format: { type: 'json_object' },
      max_completion_tokens: 2048,
    };

    if (isVisionMode) {
      // qwen3.6-27b defaults to "thinking mode" which can burn all the token
      // budget on internal reasoning, leaving nothing for the final JSON.
      // reasoning_effort: "none" forces non-thinking mode so it answers directly.
      requestBody.reasoning_effort = 'none';
      requestBody.temperature = 0.7;
      requestBody.top_p = 0.8;
    } else {
      requestBody.reasoning_effort = 'low';
      requestBody.temperature = 0.3;
    }

    const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify(requestBody),
    });

    if (!groqRes.ok) {
      const errText = await groqRes.text();
      throw new Error(`Groq API error ${groqRes.status}: ${errText}`);
    }

    const groqData = await groqRes.json();
    const decision = JSON.parse(groqData.choices[0].message.content);

    // Jangan percaya penuh matematika LLM — hitung ulang take_profit manual
    // supaya RR 1:3 dijamin presisi, bukan cuma kira-kira dari model.
    if (
      decision.signal !== 'HOLD' &&
      typeof decision.entry_point === 'number' &&
      typeof decision.stop_loss === 'number'
    ) {
      const riskDistance = Math.abs(decision.entry_point - decision.stop_loss);
      decision.take_profit =
        decision.signal === 'BUY'
          ? decision.entry_point + riskDistance * 3
          : decision.entry_point - riskDistance * 3;
    }

    res.status(200).json({
      ...decision,
      pair: context.pair || (isVisionMode ? 'Tidak disebutkan' : 'XAU/USD'),
      mode: isVisionMode ? 'vision' : 'text',
      status: decision.confidence >= CONFIDENCE_THRESHOLD ? 'signal' : 'observation',
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[agent-decision] error:', err);
    res.status(500).json({ error: err.message });
  }
};
