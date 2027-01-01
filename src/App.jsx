import { useCallback, useEffect, useRef, useState } from 'react';
import UploadPage from './UploadPage.jsx';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import './code-block.css';
import './upload-layout.css';

const examples = ['Show the latest results', 'How many records are there?', "Summarize today's data"];
const roles = [
  { id: 'admin', name: 'Admin', description: 'Manage documents and use chat', icon: '⚙' },
  { id: 'management', name: 'Management', description: 'Review information and insights', icon: '▥' },
  { id: 'user', name: 'User', description: 'Ask questions about your data', icon: '◉' }
];

function LoginPage({ onLogin }) {
  const [selectedRole, setSelectedRole] = useState('user');
  return <main className="login-shell">
    <section className="login-card" aria-labelledby="login-title">
      <div className="login-brand"><span className="login-mark" aria-hidden="true">⌕</span><span>Document Search</span></div>
      <div className="login-intro"><p className="login-eyebrow">WELCOME</p><h1 id="login-title">Sign in to continue</h1><p>Choose your account type to open your workspace.</p></div>
      <div className="role-list" role="radiogroup" aria-label="Account type">
        {roles.map(role => <button key={role.id} type="button" role="radio" aria-checked={selectedRole === role.id} className={`role-option${selectedRole === role.id ? ' selected' : ''}`} onClick={() => setSelectedRole(role.id)}>
          <span className="role-icon" aria-hidden="true">{role.icon}</span><span className="role-copy"><strong>{role.name}</strong><small>{role.description}</small></span><span className="role-check" aria-hidden="true">{selectedRole === role.id ? '✓' : ''}</span>
        </button>)}
      </div>
      <button className="login-submit" type="button" onClick={() => onLogin(selectedRole)}>Continue as {roles.find(role => role.id === selectedRole)?.name}<span aria-hidden="true">→</span></button>
      <p className="login-footnote">Your role determines which workspace you can access.</p>
    </section>
  </main>;
}

function ResultsTable({ rows }) {
  if (!rows?.length) return null;
  const columns = Object.keys(rows[0]);
  return <div className="rows"><table><thead><tr>{columns.map(column => <th key={column}>{column}</th>)}</tr></thead>
    <tbody>{rows.slice(0, 20).map((row, index) => <tr key={index}>{columns.map(column => <td key={column}>{row[column] == null ? 'NULL' : String(row[column])}</td>)}</tr>)}</tbody>
  </table></div>;
}

function CodeBlock({ children, onCopy }) {
  const code = String(children?.props?.children ?? '').replace(/\n$/, '');
  const language = String(children?.props?.className || '').replace(/^language-/, '');
  const [copied, setCopied] = useState(false);
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }
  return <div className="code-block">
    <div className="code-toolbar"><span>{language || 'Code'}</span><button type="button" onClick={copyCode} aria-label="Copy code">{copied ? 'Copied' : 'Copy code'}</button></div>
    <pre>{children}</pre>
  </div>;
}

function Message({ item, onTypingProgress, onTypingComplete }) {
  const [shownText, setShownText] = useState(item.animate ? '' : item.text);
  useEffect(() => {
    if (!item.animate) return;
    let position = 0;
    const timer = window.setInterval(() => {
      position = Math.min(position + 7, item.text.length);
      setShownText(item.text.slice(0, position));
      onTypingProgress?.();
      if (position >= item.text.length) {
        window.clearInterval(timer);
        onTypingComplete?.(item.id);
      }
    }, 14);
    return () => window.clearInterval(timer);
  }, [item.animate, item.text, onTypingProgress]);
  return <article className={`msg ${item.kind}${item.error ? ' error' : ''}`}>
    <div className="message-body">
      {item.kind === 'bot' ? <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ pre: CodeBlock }}>{shownText}</ReactMarkdown> : item.text}
    </div>
    {item.sql && <pre className="sql">{item.sql}</pre>}
    <ResultsTable rows={item.rows} />
  </article>;
}

export default function App() {
  const [role, setRole] = useState(() => sessionStorage.getItem('document-search-role'));
  const [messages, setMessages] = useState([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [chatPhase, setChatPhase] = useState('documents');
  const [recording, setRecording] = useState(false);
  const [voiceProcessing, setVoiceProcessing] = useState(false);
  const [voiceError, setVoiceError] = useState('');
  const mediaRecorderRef = useRef(null);
  const audioStreamRef = useRef(null);
  const audioChunksRef = useRef([]);
  const voiceBaseRef = useRef('');
  const chatProgressRef = useRef(null);
  const [health, setHealth] = useState({ state: 'checking', model: '' });
  const [vectorHealth, setVectorHealth] = useState({ state: 'checking', collection: '' });
  const [page, setPage] = useState('chat');
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const scrollMessagesToBottom = useCallback(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, []);
  const finishCurrentAnimations = useCallback(() => {
    setMessages(current => current.map(item => item.animate ? { ...item, animate: false } : item));
  }, []);

  function signIn(nextRole) {
    sessionStorage.setItem('document-search-role', nextRole);
    setMessages([]);
    setQuestion('');
    setRole(nextRole);
  }

  function signOut() {
    sessionStorage.removeItem('document-search-role');
    setMessages([]);
    setQuestion('');
    setRole(null);
    setPage('chat');
  }

  const canUploadDocuments = role === 'admin' || role === 'management';

  const checkHealth = useCallback(async () => {
    try {
      const response = await fetch('/api/health');
      const data = await response.json();
      setHealth({ state: data.ok ? 'ok' : 'offline', model: data.model || '' });
    } catch {
      setHealth({ state: 'offline', model: '' });
    }
  }, []);

  useEffect(() => { checkHealth(); }, [checkHealth]);
  useEffect(() => {
    fetch('/api/vectors/health')
      .then(response => response.json())
      .then(data => setVectorHealth({ state: data.ok ? 'ok' : 'offline', collection: data.collection || '', error: data.error }))
      .catch(() => setVectorHealth({ state: 'offline', collection: '' }));
  }, []);
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [messages, busy]);

  async function startVoiceSearch() {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setVoiceError('Audio recording is not supported by this browser. Try a current version of Chrome or Edge.');
      return;
    }
    setVoiceError('');
    voiceBaseRef.current = question.trim();
    audioChunksRef.current = [];
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioStreamRef.current = stream;
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type));
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorder.ondataavailable = event => { if (event.data.size) audioChunksRef.current.push(event.data); };
      recorder.onerror = () => setVoiceError('Audio recording failed. Please try again.');
      recorder.onstop = async () => {
        setRecording(false);
        stream.getTracks().forEach(track => track.stop());
        audioStreamRef.current = null;
        const audioType = recorder.mimeType || 'audio/webm';
        const extension = audioType.includes('mp4') ? 'mp4' : audioType.includes('ogg') ? 'ogg' : 'webm';
        const audio = new Blob(audioChunksRef.current, { type: audioType });
        audioChunksRef.current = [];
        if (!audio.size) {
          setVoiceError('No audio was recorded. Try again.');
          return;
        }
        setVoiceProcessing(true);
        try {
          const formData = new FormData();
          formData.append('audio', audio, `voice.${extension}`);
          const response = await fetch('/api/audio/transcribe', { method: 'POST', body: formData });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Could not transcribe the recording.');
          const transcript = String(data.text || '').trim();
          if (!transcript) throw new Error('No speech was detected. Try again.');
          const combined = [voiceBaseRef.current, transcript].filter(Boolean).join(' ').trim();
          if (combined.length > 2000) throw new Error('That spoken question is too long. Please shorten it and try again.');
          setQuestion(combined);
          submit({ preventDefault() {} }, combined, data.language);
        } catch (err) {
          setVoiceError(err.message || 'Could not transcribe the recording.');
        } finally {
          setVoiceProcessing(false);
          mediaRecorderRef.current = null;
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch (err) {
      audioStreamRef.current?.getTracks().forEach(track => track.stop());
      audioStreamRef.current = null;
      setRecording(false);
      setVoiceError(err.name === 'NotAllowedError' || err.name === 'SecurityError'
        ? 'Microphone access was blocked. Allow microphone access in your browser and try again.'
        : 'Could not start microphone recording. Please try again.');
    }
  }

  useEffect(() => () => {
    if (mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop();
    audioStreamRef.current?.getTracks().forEach(track => track.stop());
  }, []);

  if (!role) return <LoginPage onLogin={signIn} />;

  async function submit(event, spokenText, detectedLanguage) {
    event.preventDefault();
    const message = String(spokenText ?? question).trim();
    if (!message || busy) return;
    const userMessageId = crypto.randomUUID();
    setMessages(current => [...current, { id: userMessageId, kind: 'user', text: message }]);
    setQuestion('');
    setBusy(true);
    const jobId = crypto.randomUUID();
    setChatPhase('documents');
    chatProgressRef.current = setInterval(async () => {
      try {
        const response = await fetch('/api/chat/progress/' + jobId);
        if (response.ok) setChatPhase((await response.json()).phase);
      } catch {}
    }, 450);
    try {
      const response = await fetch('/api/chat', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, jobId, detectedLanguage, role })
      });
      const data = await response.json().catch(() => ({
        error: `The chat server returned an unreadable response (HTTP ${response.status}). Please retry.`
      }));
      setMessages(current => [
        ...current.map(item => item.id === userMessageId && typeof data.question === 'string'
          ? { ...item, text: data.question }
          : item),
        {
          id: crypto.randomUUID(), kind: 'bot', text: data.answer || data.error || 'No response received.', animate: true,
          error: !response.ok || Boolean(data.error), sql: data.sql, rows: data.rows
        }
      ]);
    } catch {
      setMessages(current => [...current, { kind: 'bot', error: true, text: 'Could not reach the chat server. Make sure the app is running and try again.' }]);
    } finally {
      if (chatProgressRef.current) clearInterval(chatProgressRef.current);
      chatProgressRef.current = null;
      setBusy(false);
      inputRef.current?.focus();
      checkHealth();
    }
  }

  const hasMessages = messages.length > 0;
  return <main className={`app${page === 'upload' ? ' app-upload' : ''}`}>
    <header className="top">
      <div className="brand"><div className="logo" aria-hidden="true">⌕</div><div><h1>Document Search</h1>
      {/* <div className="sub">Ask questions about your HMI MES data</div> */}
      
      
      </div></div>
      {/* <div className="status"><span className={`dot ${health.state === 'ok' ? 'ok' : ''}`} /><span>{health.state === 'checking' ? 'Checking connections…' : health.state === 'ok' ? `Connected · ${health.model}` : 'Database connection unavailable'}</span></div> */}
      <nav className="main-nav" aria-label="Main navigation">
        <button className={page === 'chat' ? 'active' : ''} onClick={() => setPage('chat')}>Chat</button>
        {canUploadDocuments && <button className={page === 'upload' ? 'active' : ''} onClick={() => { finishCurrentAnimations(); setPage('upload'); }}>Upload documents</button>}
      </nav>
      <div className="account-menu"><span className="account-role">{roles.find(item => item.id === role)?.name}</span><button type="button" onClick={signOut}>Sign out</button></div>
    </header>
    {page === 'upload' ? <UploadPage vectorHealth={vectorHealth} role={role} /> : <>
    <section className="messages" ref={listRef} aria-live="polite">
      {!hasMessages && <div className="welcome"><div className="big" aria-hidden="true">◉</div><h2>What would you like to know?</h2><p>Ask a question in plain language. I’ll look up the matching records and explain what I find.</p><div className="examples">{examples.map(example => <button className="chip" key={example} onClick={() => { setQuestion(example); inputRef.current?.focus(); }}>{example}</button>)}</div></div>}
      {messages.map((item, index) => <Message item={item} key={item.id || index} onTypingProgress={scrollMessagesToBottom} onTypingComplete={id => {
        setMessages(current => current.map(message => message.id === id ? { ...message, animate: false } : message));
      }} />)}
      {busy && <div className="msg bot chat-progress" role="status" aria-live="polite">
        <div>
          <div className="chat-thinking"><strong>Thinking</strong><span className="thinking-dots" aria-hidden="true"><i /><i /><i /></span></div>
          {/* <div className="chat-phase-label">{chatPhase === 'translating' ? 'Translating your question' : chatPhase === 'documents' ? 'Searching uploaded documents' : chatPhase === 'database' ? 'Checking the database' : chatPhase === 'generating' ? 'Preparing your answer' : 'Working…'}</div>
          <div className="chat-progress-steps">
            <span className={chatPhase === 'documents' ? 'active' : 'done'}>Documents</span>
            <span className={chatPhase === 'database' ? 'active' : ['generating', 'complete'].includes(chatPhase) ? 'done' : ''}>Database</span>
            <span className={chatPhase === 'generating' ? 'active' : chatPhase === 'complete' ? 'done' : ''}>Answer</span>
          </div> */}
        </div>
      </div>}
    </section>
    <form className="composer" onSubmit={submit}>
      <input ref={inputRef} value={question} onChange={event => setQuestion(event.target.value)} autoComplete="off" placeholder="Ask a question about your data…" maxLength={2000} aria-label="Question" />
      <button type="button" className={`voice-button${recording ? ' recording' : ''}`} onClick={() => recording ? mediaRecorderRef.current?.stop() : startVoiceSearch()} disabled={busy || voiceProcessing} aria-label={recording ? 'Stop voice recording' : 'Start voice search'} aria-pressed={recording} title={recording ? 'Stop recording' : 'Search by voice'}>{recording ? '■' : '🎙'}</button>
      <button className="send" disabled={busy || voiceProcessing || recording || !question.trim()}>{busy ? 'Sending…' : 'Send'}</button>
      {recording && <div className="voice-status" role="status">Recording… click the microphone again to finish.</div>}
      {voiceProcessing && <div className="voice-status" role="status">Transcribing audio and detecting its language…</div>}      {voiceError && <div className="voice-error" role="status">{voiceError}</div>}
    </form>
    {/* <div className="fine">Results come directly from your connected database.</div> */}
    </>}
    <footer className="app-footer">Developed and maintained by <a href="https://napeans.com/" target="_blank" rel="noreferrer">Napeans Technologies</a><span aria-hidden="true"> · </span>© {new Date().getFullYear()} Napeans Technologies. All rights reserved.</footer>
  </main>;
}
