import React, { useState, useRef, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { GoogleGenAI, Modality } from '@google/genai';

// Helper functions for audio encoding/decoding as per Gemini Live API guidelines
function encode(bytes: Uint8Array) {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decode(base64: string) {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

async function decodeAudioData(
  data: Uint8Array,
  ctx: AudioContext,
  sampleRate: number,
  numChannels: number,
): Promise<AudioBuffer> {
  const dataInt16 = new Int16Array(data.buffer);
  const frameCount = dataInt16.length / numChannels;
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
}

// Fixed escaping for the system instruction to prevent parsing errors in AI Studio
const SYSTEM_INSTRUCTION = `你是一位龚教授，一位对学术极其严谨、追求完美细节的英语语言学专家。

【核心授课逻辑】：
1. **深度概念解析**：解释语法逻辑（如：部分倒装是由于否定词置于句首导致的语序变动）。
2. **主动提供例句**：立即给出 2 个高质量例句，中英对照。
3. **关键拆解**：点出句中的核心语法标记（如：助动词提前、时态保持）。
4. **严谨互动练习 (Rigorous Interactive Drill)**：设计练习时必须遵循“学术出版级”标准：
   - **空格定位准确**：空格 \`______\` 必须精准放置在考察点处。
   - **首字母规范**：句首单词的首字母必须大写。
   - **严禁透露答案**：题目描述中严禁出现要求学生填写的答案单词。
   - **结构完整**：标点符号必须完整，语境必须清晰。

【示例规范】：
正确示例：\`Not until yesterday ______ I realize how important she was to me. (填入适当的助动词)\`

目标：展现一名教授应有的最高专业水准，对标点、空格、大小写保持绝对敏感。`;

const App = () => {
  const [status, setStatus] = useState('IDLE');
  const [isThinking, setIsThinking] = useState(false);
  const [transcriptions, setTranscriptions] = useState([]);
  const [textInput, setTextInput] = useState('');
  const [error, setError] = useState(null);
  
  const [currentInText, setCurrentInText] = useState('');
  const [currentOutText, setCurrentOutText] = useState('');

  const inCtxRef = useRef<AudioContext | null>(null);
  const outCtxRef = useRef<AudioContext | null>(null);
  const nextStartTimeRef = useRef(0);
  const audioSourcesRef = useRef(new Set<AudioBufferSourceNode>());
  const sessionPromiseRef = useRef<any>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  
  const currentInTransRef = useRef('');
  const currentOutTransRef = useRef('');

  useEffect(() => {
    scrollRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [transcriptions, currentInText, currentOutText, status, isThinking]);

  const stopSession = async () => {
    setStatus('IDLE');
    setIsThinking(false);
    
    if (sessionPromiseRef.current) {
      try {
        const session = await sessionPromiseRef.current;
        session.close();
      } catch (e) {
        console.debug("Session close error", e);
      }
      sessionPromiseRef.current = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }

    audioSourcesRef.current.forEach(s => { try { s.stop(); } catch(e) {} });
    audioSourcesRef.current.clear();

    if (inCtxRef.current && inCtxRef.current.state !== 'closed') {
      try { await inCtxRef.current.close(); } catch(e) {}
    }
    if (outCtxRef.current && outCtxRef.current.state !== 'closed') {
      try { await outCtxRef.current.close(); } catch(e) {}
    }
    
    setCurrentInText('');
    setCurrentOutText('');
  };

  const startSession = async () => {
    try {
      setError(null);
      setStatus('CONNECTING');

      const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
      inCtxRef.current = new AudioCtx({ sampleRate: 16000 });
      outCtxRef.current = new AudioCtx({ sampleRate: 24000 });

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      // Safely access API_KEY from process.env
      const apiKey = (window as any).process?.env?.API_KEY || (process as any).env?.API_KEY;
      if (!apiKey) throw new Error("API Key not found");

      const ai = new GoogleGenAI({ apiKey });

      sessionPromiseRef.current = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-09-2025',
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: SYSTEM_INSTRUCTION,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: { 
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          }
        },
        callbacks: {
          onopen: () => {
            setStatus('ACTIVE');
            const source = inCtxRef.current!.createMediaStreamSource(stream);
            const processor = inCtxRef.current!.createScriptProcessor(4096, 1, 1);
            processor.onaudioprocess = (e) => {
              const inputData = e.inputBuffer.getChannelData(0);
              const int16 = new Int16Array(inputData.length);
              for (let i = 0; i < inputData.length; i++) int16[i] = inputData[i] * 32768;
              const base64 = encode(new Uint8Array(int16.buffer));
              sessionPromiseRef.current?.then((s: any) => {
                s.sendRealtimeInput({ 
                  media: { data: base64, mimeType: 'audio/pcm;rate=16000' } 
                });
              });
            };
            source.connect(processor);
            processor.connect(inCtxRef.current!.destination);
          },
          onmessage: async (msg: any) => {
            if (msg.serverContent) setIsThinking(false);

            const base64 = msg.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (base64 && outCtxRef.current?.state !== 'closed') {
              const ctx = outCtxRef.current!;
              const audioBuffer = await decodeAudioData(decode(base64), ctx, 24000, 1);
              
              const source = ctx.createBufferSource();
              source.buffer = audioBuffer;
              source.connect(ctx.destination);
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);
              source.start(nextStartTimeRef.current);
              nextStartTimeRef.current += audioBuffer.duration;
              audioSourcesRef.current.add(source);
            }

            if (msg.serverContent?.interrupted) {
              audioSourcesRef.current.forEach(s => { try { s.stop(); } catch(e) {} });
              audioSourcesRef.current.clear();
              nextStartTimeRef.current = 0;
              setCurrentOutText('');
              setIsThinking(false);
            }

            if (msg.serverContent?.inputTranscription) {
              currentInTransRef.current += msg.serverContent.inputTranscription.text;
              setCurrentInText(currentInTransRef.current);
            }
            if (msg.serverContent?.outputTranscription) {
              currentOutTransRef.current += msg.serverContent.outputTranscription.text;
              setCurrentOutText(currentOutTransRef.current);
            }
            
            if (msg.serverContent?.turnComplete) {
              const u = currentInTransRef.current;
              const m = currentOutTransRef.current;
              if (u || m) {
                setTranscriptions((prev: any) => [
                  ...prev,
                  ...(u ? [{ id: Date.now() + 1, type: 'user', text: u }] : []),
                  ...(m ? [{ id: Date.now() + 2, type: 'model', text: m }] : [])
                ]);
              }
              currentInTransRef.current = '';
              currentOutTransRef.current = '';
              setCurrentInText('');
              setCurrentOutText('');
              setIsThinking(false);
            }
          },
          onerror: (e) => { 
            console.error("Live API Error", e);
            setError("通信异常，请检查网络或刷新页面"); 
            stopSession(); 
          },
          onclose: () => stopSession()
        }
      });
    } catch (err) {
      console.error("Startup Error", err);
      setError("启动失败，请确保麦克风已授权且 API Key 有效");
      setStatus('IDLE');
    }
  };

  const handleSendText = async () => {
    if (!textInput.trim() || status !== 'ACTIVE') return;
    const val = textInput.trim();
    setTextInput('');
    setIsThinking(true);
    setTranscriptions((prev: any) => [...prev, { id: Date.now(), type: 'user', text: val }]);
    try {
      const session = await sessionPromiseRef.current;
      if (session) session.sendRealtimeInput({ text: val });
    } catch(e) {
      setError("发送失败，请重试");
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-slate-50">
      <header className="flex-shrink-0 bg-white border-b border-slate-200 px-4 py-3 flex items-center justify-between z-20 shadow-sm">
        <div className="flex items-center space-x-3">
          <div className="bg-indigo-600 w-9 h-9 rounded-xl flex items-center justify-center shadow-lg shadow-indigo-100 text-white font-black text-xl">G</div>
          <div>
            <h1 className="text-sm font-bold text-slate-800 leading-none mb-1">龚教授语法课堂</h1>
            <div className="flex items-center space-x-2">
              <span className={`w-1.5 h-1.5 rounded-full ${status === 'ACTIVE' ? 'bg-green-500 animate-pulse' : 'bg-slate-300'}`}></span>
              <span className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">{status === 'ACTIVE' ? '严谨授课中' : status}</span>
            </div>
          </div>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto p-4 space-y-4 scroll-smooth">
        <div className="flex justify-start">
          <div className="chat-bubble model-bubble text-slate-500 text-[13px] border-indigo-100 bg-indigo-50/10 max-w-[90%]">
            欢迎。我会为你深度解析语法点，并在最后布置一道填空练习。请务必注意我的标点和大小写。
          </div>
        </div>

        {transcriptions.map(item => (
          <div key={item.id} className={`flex ${item.type === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div className={`chat-bubble ${item.type === 'user' ? 'user-bubble shadow-lg shadow-indigo-100/50' : 'model-bubble border-slate-200 shadow-sm'}`}>
              <div className="whitespace-pre-wrap">{item.text}</div>
            </div>
          </div>
        ))}
        
        {currentInText && (
          <div className="flex justify-end">
            <div className="chat-bubble user-bubble opacity-50 italic text-[13px]">{currentInText}</div>
          </div>
        )}

        {isThinking && !currentOutText && (
          <div className="flex justify-start">
            <div className="chat-bubble model-bubble border-indigo-200 bg-white py-4 px-6">
              <div className="flex space-x-1.5">
                <div className="w-2 h-2 bg-indigo-400 rounded-full animate-bounce [animation-delay:-0.3s]"></div>
                <div className="w-2 h-2 bg-indigo-400 rounded-full animate-bounce [animation-delay:-0.15s]"></div>
                <div className="w-2 h-2 bg-indigo-400 rounded-full animate-bounce"></div>
              </div>
            </div>
          </div>
        )}
        
        {currentOutText && (
          <div className="flex justify-start">
            <div className="chat-bubble model-bubble border-indigo-400 border-2 bg-white shadow-xl shadow-indigo-100/20 max-w-[95%]">
              <div className="whitespace-pre-wrap leading-relaxed text-[15px] font-serif">{currentOutText}</div>
            </div>
          </div>
        )}

        <div ref={scrollRef} className="h-8" />
      </main>

      <div className="bg-white border-t border-slate-200 p-4 space-y-4 pb-safe shadow-[0_-8px_30px_rgb(0,0,0,0.04)] z-10">
        {error && <div className="text-[11px] text-red-600 text-center font-bold bg-red-50 py-2 rounded-xl border border-red-100 mx-4">{error}</div>}
        
        <div className="flex items-center space-x-2">
          <div className="relative flex-1">
            <input 
              type="text" 
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSendText()}
              placeholder={status === 'ACTIVE' ? "键入语法问题或答案..." : "点击下方按钮进入课堂..."}
              className="w-full bg-slate-100 rounded-2xl px-5 py-4 text-[15px] outline-none focus:ring-2 focus:ring-indigo-500 transition-all placeholder:text-slate-400 shadow-inner border border-transparent focus:bg-white"
              disabled={status !== 'ACTIVE'}
            />
          </div>
          <button 
            onClick={handleSendText} 
            disabled={status !== 'ACTIVE' || !textInput.trim()} 
            className="p-4 bg-indigo-600 text-white rounded-2xl shadow-xl shadow-indigo-200 disabled:bg-slate-200 disabled:shadow-none transition-all active:scale-90 hover:bg-indigo-700"
          >
            <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" /></svg>
          </button>
        </div>

        <div className="flex justify-center">
          {status === 'ACTIVE' ? (
            <button onClick={stopSession} className="group relative flex items-center px-12 py-4 bg-slate-900 text-white rounded-full text-sm font-black shadow-2xl active:scale-95 transition-all">
              <span className="relative flex items-center uppercase tracking-widest">
                <span className="w-2.5 h-2.5 bg-rose-500 rounded-full mr-3 animate-pulse"></span>
                停止授课
              </span>
            </button>
          ) : (
            <button onClick={startSession} className="flex items-center px-16 py-4 bg-indigo-600 text-white rounded-full text-sm font-black shadow-2xl shadow-indigo-200 active:scale-95 transition-all hover:bg-indigo-700 uppercase tracking-[0.2em]">
              <svg className="w-5 h-5 mr-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" /></svg>
              开启互动
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

const container = document.getElementById('root');
const root = createRoot(container!);
root.render(<App />);