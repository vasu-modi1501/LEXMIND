require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const fetch = global.fetch || require('node-fetch');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const port = process.env.PORT || 5000;

// Middleware
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS']
}));
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));

// Serve static files from public/uploads
const uploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}
app.use('/api/uploads', express.static(uploadsDir));

// Error handler for Multer limits
const handleMulterError = (err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ error: 'File too large (limit is 100MB)' });
        }
        return res.status(400).json({ error: err.message });
    }
    next(err);
};

// Multer for file uploads - allow up to 100MB for large videos
const storage = multer.memoryStorage();
const upload = multer({ 
    storage,
    limits: { fileSize: 100 * 1024 * 1024 } 
});

app.use(handleMulterError);

// Helper to call AI API directly with Gemini
async function callAI(messages, modelId = 'gemini-2.5-flash', isJsonMode = false) {
    try {
        if (!process.env.GEMINI_API_KEY) {
            throw new Error("GEMINI_API_KEY is missing");
        }

        console.log(`[AI] Attempting call with Gemini (${modelId}, JSON=${isJsonMode})...`);
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        
        const generationConfig = {};
        if (isJsonMode) {
            generationConfig.responseMimeType = "application/json";
        }

        const model = genAI.getGenerativeModel({ 
            model: modelId,
            generationConfig
        });
        
        const prompt = messages.map(m => {
            const content = typeof m.content === 'object' ? JSON.stringify(m.content) : m.content;
            return `${m.role.toUpperCase()}: ${content}`;
        }).join('\n\n');
        
        const result = await model.generateContent(prompt);
        return result.response.text();

    } catch (err) {
        console.error('[AI Error]:', err.message);
        throw new Error(`AI generation failed: ${err.message}`);
    }
}


// ============================================
// ENDPOINT 1: PDF/FIR Analysis
// ============================================
app.post('/analyze-fir', upload.single('data'), async (req, res) => {
    try {
        if (!req.file) {
            console.error('No file received');
            return res.status(400).json({ error: 'No PDF uploaded' });
        }

        console.log(`Processing file: ${req.file.originalname} (${req.file.size} bytes)`);

        // Extract text from PDF
        let extractedText = "";
        try {
            const pdfData = await pdfParse(req.file.buffer);
            extractedText = pdfData.text;
            console.log("PDF Text Extracted, length:", extractedText.length);
            
            // Validate that PDF extraction was successful
            if (!extractedText || extractedText.trim().length === 0) {
                console.error("PDF Parsing Warning: No text content extracted");
                return res.status(400).json({ 
                    error: "The PDF file appears to be empty or unreadable. Please ensure it's a valid, non-encrypted PDF with text content.",
                    code: "EMPTY_PDF"
                });
            }
            
            if (extractedText.length < 100) {
                console.warn("PDF Warning: Very short extracted text (" + extractedText.length + " chars) - may not be a valid FIR");
            }
        } catch (pdfError) {
            console.error("PDF Parsing Error:", pdfError);
            return res.status(500).json({ 
                error: "Failed to parse the PDF file. It may be corrupted, encrypted, or in an unsupported format. Please upload a readable PDF file.",
                code: "PDF_PARSING_ERROR"
            });
        }

        const prompt = `
        You are a legal document validator specializing in Indian Police FIRs (First Information Reports).
        Your job is to extract information from FIR documents, NOT to reject them for missing fields.
        
        VALIDATION RULES FOR FIR DETECTION:
        1. A valid FIR MUST have: a FIR number/Case number AND a Police Station name
        2. IPC sections are OPTIONAL - extract them if present, but don't reject the FIR if missing
        3. Only return isFIR: false if the document is clearly NOT a police FIR (e.g., it's a complaint letter, invitation, advertisement, etc.)
        4. Accept variations in format, layout, and language (handwritten, typed, partial scans, etc.)
        5. CRITICAL: If you find a FIR number, ALWAYS extract it. NEVER use "Unknown" or "N/A" for the firNumber.

        If it IS a valid FIR (has FIR number + Police Station), extract ALL available details into this JSON:
        {
            "isFIR": true,
            "firNumber": "The actual FIR number found (e.g., 123/2024, ABC123, Case-456)",
            "incidentDate": "Date and time of incident, or empty string if not found",
            "location": "Exact place of occurrence, or empty string if not found",
            "policeStation": "Police Station name where FIR was registered",
            "sections": ["IPC sections if found (e.g., 302, 34), or empty array if not found"],
            "incidentSummary": "Narrative summary of the incident, or empty string if not found",
            "accused": ["Names of accused persons, or empty array if not found"],
            "witnesses": ["Names of witnesses, or empty array if not found"],
            "complainant": "Name of complainant or FIR informant, or empty string if not found",
            "evidence": ["Evidence items mentioned, or empty array if not found"],
            "ipcProvisions": ["Applicable IPC provisions, or empty array if not found"],
            "legalStrategy": ["Key strategic points based on the FIR, or empty array"],
            "defenseStrategy": ["Potential defense angles based on facts, or empty array"],
            "timeline": ["Timeline events with dates if available, or empty array"]
        }

        If it is NOT a valid FIR (clearly not a police report), return ONLY:
        {
            "isFIR": false,
            "error": "Specific reason why this is not an FIR document"
        }

        IMPORTANT RULES:
        - Always return valid JSON only. No markdown, no explanations.
        - If a field cannot be found, use empty string "" for text fields or empty array [] for array fields.
        - NEVER return "N/A", "Unknown", "Not available", or "Not found" - use empty strings instead.
        - If you find a FIR number but it's partially visible, extract what you can see.
        - Be lenient with format variations - FIRs can look very different.

        TEXT TO ANALYZE:
        ${extractedText}
        `;

        const messages = [
            { role: "system", content: "You are a strict legal document validator. Respond purely with JSON." },
            { role: "user", content: prompt }
        ];

        const text = await callAI(messages, 'gemini-2.5-flash', true);

        console.log("Raw AI response received.");

        // Parse JSON response safely
        let data;
        try {
            const cleanedText = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
            data = JSON.parse(cleanedText);
        } catch (parseError) {
            console.error("JSON Parsing Error:", parseError, "Raw response:", text.substring(0, 200));
            return res.status(500).json({
                error: "Failed to process AI analysis. The response was malformed. Please try again.",
                code: "AI_RESPONSE_ERROR"
            });
        }

        // Validate JSON structure
        if (!data || typeof data !== 'object') {
            console.log("Validation Failed: Response is not a valid object");
            return res.status(400).json({
                error: "Invalid analysis response. Please upload a valid FIR document.",
                code: "INVALID_RESPONSE"
            });
        }

        // If AI determined it's not a valid FIR, trust that decision
        if (data.isFIR === false) {
            console.log("Validation Failed: AI determined document is not a valid FIR.", data.error);
            return res.status(400).json({
                error: data.error || "This document does not appear to be a valid FIR. Please ensure it contains a Case/FIR number and Police Station details.",
                code: "INVALID_DOCUMENT"
            });
        }

        // If it's marked as FIR, validate it has critical fields
        if (data.isFIR !== true) {
            console.log("Validation Failed: isFIR field is missing or false");
            return res.status(400).json({
                error: "Document validation failed. Please upload a valid FIR document.",
                code: "VALIDATION_FAILED"
            });
        }

        // Check for required fields (FIR number and Police Station are essential)
        if (!data.firNumber || data.firNumber === "" || data.firNumber === "N/A" || data.firNumber === "Unknown") {
            console.log("Validation Failed: No valid FIR number found", data);
            return res.status(400).json({
                error: "Could not identify a valid FIR number in the document. Please ensure the document clearly shows the Case/FIR number.",
                code: "NO_FIR_NUMBER"
            });
        }

        if (!data.policeStation || data.policeStation === "" || data.policeStation === "N/A") {
            console.log("Validation Failed: No police station found", data);
            return res.status(400).json({
                error: "Could not identify the Police Station from the document. Please ensure it's clearly stated in the FIR.",
                code: "NO_POLICE_STATION"
            });
        }

        // IPC sections are OPTIONAL - don't reject if missing
        if (!data.sections) {
            data.sections = [];
        }
        if (!data.accused) {
            data.accused = [];
        }
        if (!data.witnesses) {
            data.witnesses = [];
        }
        if (!data.evidence) {
            data.evidence = [];
        }
        if (!data.timeline) {
            data.timeline = [];
        }

        // Additional safety: check if it actually looks like a FIR
        const lowerText = extractedText.toLowerCase();
        const hasFirIndicators = lowerText.includes('fir') || lowerText.includes('police') || lowerText.includes('case') || lowerText.includes('accused');
        
        if (!hasFirIndicators) {
            console.log("Validation Warning: Document lacks typical FIR keywords");
            return res.status(400).json({
                error: "The document does not appear to be a valid Police FIR. Please check and try again.",
                code: "INVALID_DOCUMENT"
            });
        }

        console.log("✅ Analysis successful. FIR Number:", data.firNumber, "| Police Station:", data.policeStation);
        res.json(data);

    } catch (err) {
        console.error("Error in FIR analysis:", err);
        res.status(500).json({ error: err.message, details: "Check server logs." });
    }
});

// ============================================
// ENDPOINT 2: Evidence Analysis
// ============================================
app.post('/analyze-evidence', upload.single('media'), async (req, res) => {
    try {
        if (!req.file) {
            console.error('No file received for evidence analysis');
            return res.status(400).json({ error: 'No media uploaded' });
        }

        // Validate file type
        const validTypes = ['image/png', 'image/jpeg', 'image/jpg', 'video/mp4', 'video/quicktime', 'video/webm'];
        if (!validTypes.includes(req.file.mimetype)) {
            console.error('Invalid file type:', req.file.mimetype);
            return res.status(400).json({ 
                error: `Unsupported file type: ${req.file.mimetype}. Please upload MP4, MOV, WEBM, JPG, or PNG.`,
                code: "INVALID_FILE_TYPE"
            });
        }

        console.log(`[Evidence] Processing file: ${req.file.originalname} (${req.file.size} bytes, type: ${req.file.mimetype})`);

        // Check Gemini API key
        if (!process.env.GEMINI_API_KEY) {
            throw new Error("GEMINI_API_KEY is missing. Required for visual/video evidence analysis.");
        }

        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const modelName = "gemini-2.5-flash";
        
        const prompt = `You are a forensic evidence analyzer for Indian criminal law. Analyze this image or video footage as potential evidence.

ANALYZE FOR:
1. Type of incident (accident, crime, property damage, assault, etc.)
2. Who appears to be at fault based on visual evidence
3. Detailed observations from the visual evidence
4. Relevant IPC sections that might apply

RESPOND ONLY WITH VALID JSON in this exact format:
{
    "crimeType": "Specific type of crime or accident observed",
    "fault": "Clear description of who appears to be at fault and why",
    "reasoning": "Detailed visual analysis including timestamps, objects, positions, behaviors observed",
    "ipcSections": ["Relevant IPC Section 304 for death", "Section 337 for injury", "Section 379 for theft", etc.]
}

BE SPECIFIC:
- Describe what you actually see in the video/image
- Identify parties involved and their actions
- Note timestamps if this is video evidence
- Be objective and fact-based
- Include relevant injury/damage descriptions
- Return empty array for ipcSections if no clear sections apply`;

        console.log(`[Evidence] Calling Gemini (${modelName}) for evidence analysis...`);
        
        const model = genAI.getGenerativeModel({ 
            model: modelName,
            generationConfig: { responseMimeType: "application/json" }
        });
        
        const response = await model.generateContent([
            prompt,
            {
                inlineData: {
                    data: req.file.buffer.toString("base64"),
                    mimeType: req.file.mimetype
                }
            }
        ]);
        
        if (!response || !response.response) {
            throw new Error(`Gemini model failed to process the evidence. Model returned empty response.`);
        }
        
        const responseText = response.response.text();
        console.log('[Evidence] Raw Gemini response received, length:', responseText.length);
        
        // Parse JSON response safely
        let data;
        try {
            const cleanedText = responseText.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
            data = JSON.parse(cleanedText);
        } catch (parseError) {
            console.error('[Evidence] JSON Parse Error:', parseError, 'Raw response:', responseText.substring(0, 300));
            return res.status(500).json({ 
                error: "Failed to parse AI analysis response. Please try again.",
                code: "AI_RESPONSE_ERROR"
            });
        }

        // Validate response structure
        if (!data || typeof data !== 'object') {
            console.error('[Evidence] Invalid response structure');
            return res.status(500).json({ 
                error: "Invalid analysis response structure.",
                code: "INVALID_RESPONSE"
            });
        }

        // Ensure required fields exist
        if (!data.crimeType) data.crimeType = "Unknown incident";
        if (!data.fault) data.fault = "Cannot determine from visual evidence";
        if (!data.reasoning) data.reasoning = "Visual analysis incomplete";
        if (!data.ipcSections) data.ipcSections = [];

        // Ensure ipcSections is an array
        if (!Array.isArray(data.ipcSections)) {
            data.ipcSections = [];
        }

        // Save file locally for playback
        try {
            const fileExt = path.extname(req.file.originalname);
            const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1E9)}${fileExt}`;
            const finalPath = path.join(uploadsDir, uniqueName);
            fs.writeFileSync(finalPath, req.file.buffer);
            data.fileUrl = `/api/uploads/${uniqueName}`;
            console.log('[Evidence] File saved to:', finalPath);
        } catch (saveErr) {
            console.warn('[Evidence] Failed to save file locally:', saveErr.message);
            data.fileUrl = null; // Don't fail the analysis if we can't save the file
        }

        console.log('✅ Evidence analyzed successfully. Crime Type:', data.crimeType);
        res.json(data);
        
    } catch (err) {
        console.error("[Evidence Analysis Error]:", err.message);
        res.status(500).json({ 
            error: "Failed to process visual evidence: " + (err.message || "Unknown error"),
            code: "ANALYSIS_ERROR"
        });
    }
});

// Load legal data for context injection
let ipcData = [];
try {
    const ipcPath = path.join(__dirname, '..', '..', 'legallaws', 'ipc.json');
    if (fs.existsSync(ipcPath)) {
        ipcData = JSON.parse(fs.readFileSync(ipcPath, 'utf8'));
        console.log(`✅ Loaded ${ipcData.length} IPC legal records for Lexmind AI.`);
    } else {
        console.warn("⚠️ ipc.json not found. Legal context injection will be limited.");
    }
} catch (err) {
    console.error("❌ Error loading ipc.json:", err.message);
}

// ============================================
// ENDPOINT 3: Generic AI Chat (Required by ChatAssistant)
// ============================================
app.post('/chat', async (req, res) => {
    try {
        const { message, firContext, history = [] } = req.body;
        if (!message) {
            return res.status(400).json({ error: 'Message is required' });
        }

        console.log(`[Chat] Processing message: "${message.substring(0, 50)}..."`);

        let contextPrompt = "";
        if (firContext) {
            contextPrompt = `
            THE USER IS CURRENTLY CONSULTING ON THIS CASE:
            FIR Number: ${firContext.firNumber}
            Location: ${firContext.location}
            Police Station: ${firContext.policeStation}
            IPC Sections: ${firContext.sections?.join(', ')}
            Summary: ${firContext.incidentSummary}
            `;
        }

        const systemPrompt = `
        You are LexMind AI, a specialized legal assistant focusing on Indian Criminal Law (IPC, CrPC, BNS).
        Your goal is to provide strategic legal advice, explain complex laws in simple terms, and help users understand their rights.
        
        ${contextPrompt}

        Tone: Professional, supportive, and clear.
        Language: English (with a touch of Hinglish if appropriate for the Indian context, unless the user specifies otherwise).
        
        Structure your response with clear headings and bullet points where helpful.
        Always include a disclaimer that you are an AI assistant and not a replacement for professional legal advice.
        `;

        const messages = [
            { role: "system", content: systemPrompt },
            ...history.slice(-10).map(m => ({ 
                role: m.role, 
                content: typeof m.content === 'object' ? (m.content.text || JSON.stringify(m.content)) : m.content 
            })),
            { role: "user", content: message }
        ];

        // Call AI (using gemini-2.5-flash as configured in this server)
        const aiResponse = await callAI(messages, 'gemini-2.5-flash');

        res.json({ output: aiResponse });

    } catch (err) {
        console.error('[Chat Error]:', err);
        res.status(500).json({ error: "Chat service is currently unavailable. " + err.message });
    }
});

// ============================================
// ENDPOINT 4: Lexmind AI Chat (Premium)
// ============================================
app.post('/api/lexmind/chat', async (req, res) => {
    try {
        const { user_message, language = 'hinglish', history = [] } = req.body;
        if (!user_message) {
            return res.status(400).json({ error: 'Message is required' });
        }

        console.log(`[Lexmind] Processing message in ${language}: "${user_message.substring(0, 50)}..."`);

        // 1. Contextual Search (Simple Keyword Match)
        const keywords = user_message.toLowerCase().split(' ').filter(word => word.length > 3);
        let relevantContext = "";
        if (ipcData.length > 0) {
            const matches = ipcData.filter(item => 
                keywords.some(kw => item.question.toLowerCase().includes(kw) || item.answer.toLowerCase().includes(kw))
            ).slice(0, 5); // Limit to top 5 matches
            
            if (matches.length > 0) {
                relevantContext = matches.map(m => `Q: ${m.question}\nA: ${m.answer}`).join('\n\n');
                console.log(`[Lexmind] Found ${matches.length} relevant legal context segments.`);
            }
        }

        // 2. System Prompt
        const systemPrompt = `
        You are Lexmind AI, an intelligent Indian legal assistant.
        Your goal is to help users understand legal issues in simple, calm, and professional language.
        You must respond in ${language}. 
        If ${language} is 'hinglish', use a mix of Hindi and English like a typical Indian conversation.

        STRUCTURE OF RESPONSE:
        Your response MUST be a JSON object with these fields:
        {
          "text": "The conversational response to the user",
          "questions": ["2-3 clarifying questions to understand their case better"],
          "laws": ["Specific Indian laws or sections applicable"],
          "explanation": "A very simple explanation of their legal situation",
          "steps": ["Step-by-step actionable advice"],
          "risk_level": "Low | Moderate | High | Critical"
        }

        RULES:
        - Identify applicable Indian laws (IPC, CRPC, Constitution, etc.)
        - Never hallucinate laws. Use the provided context if available.
        - Be supportive, clear, and professional. Not robotic.
        - Always suggest consulting a real lawyer for serious matters.
        - If the user is just saying hello, still return the JSON structure but with appropriate content.

        ${relevantContext ? `RELEVANT LEGAL CONTEXT:\n${relevantContext}` : ""}
        `;

        const messages = [
            { role: "system", content: systemPrompt },
            ...history.slice(-5).map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: typeof m.content === 'object' ? JSON.stringify(m.content) : m.content })),
            { role: "user", content: user_message }
        ];

        const aiResponse = await callAI(messages, 'gemini-2.5-flash', true);
        
        // Clean AI response in case it contains markdown blocks
        const cleanedJson = aiResponse.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
        const data = JSON.parse(cleanedJson);

        res.json(data);

    } catch (err) {
        console.error('[Lexmind Chat Error]:', err);
        res.status(500).json({ error: "Lexmind AI is currently unavailable. " + err.message });
    }
});

// ============================================
// ENDPOINT 5: ElevenLabs TTS
// ============================================
app.post('/lexmind/tts', async (req, res) => {
    try {
        const { text } = req.body;
        if (!text) return res.status(400).json({ error: 'Text is required' });

        const apiKey = process.env.ELEVENLABS_API_KEY;
        if (!apiKey) throw new Error("ELEVENLABS_API_KEY is missing.");

        const voiceId = "pNInz6obpg8ndclQU7C3"; // A natural, professional voice (can change)
        
        console.log(`[TTS] Generating voice for text: "${text.substring(0, 50)}..."`);

        const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
            method: 'POST',
            headers: {
                'xi-api-key': apiKey,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                text: text,
                model_id: "eleven_multilingual_v2",
                voice_settings: {
                    stability: 0.5,
                    similarity_boost: 0.75
                }
            })
        });

        if (!response.ok) {
            const err = await response.text();
            throw new Error(`ElevenLabs Error: ${err}`);
        }

        const audioBuffer = await response.arrayBuffer();
        res.set('Content-Type', 'audio/mpeg');
        res.send(Buffer.from(audioBuffer));

    } catch (err) {
        console.error('[TTS Error]:', err);
        res.status(500).json({ error: "Voice generation failed." });
    }
});

// Health Check
app.get('/health', (req, res) => {
    res.json({ status: 'ok', message: 'LexMind Backend Running' });
});

// Serve frontend dist directory if it exists, providing SPA routing
const distDir = path.join(__dirname, '..', '..', 'dist');
if (fs.existsSync(distDir)) {
    console.log(`\n📦 Serving frontend static files from: ${distDir}`);
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
    });
}

// Start Server
app.listen(port, '0.0.0.0', () => {
    console.log(`\n🚀 LexMind Backend listening on http://localhost:${port}`);
    console.log(`   - POST /analyze-fir      → FIR PDF Analysis`);
    console.log(`   - POST /chat             → AI Chat Assistant`);
    console.log(`   - POST /api/lexmind/chat → Premium Lexmind Chat`);
    console.log(`   - POST /api/lexmind/tts  → ElevenLabs Voice`);
    console.log(`   - GET  /health           → Health Check\n`);
});
