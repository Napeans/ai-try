import { useCallback, useEffect, useRef, useState } from 'react';
import UploadPage from './UploadPage.jsx';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const examples = ['Show the latest results', 'How many records are there?', "Summarize today's data"];

function ResultsTable({ rows }) {
  if (!rows?.length) return null;
  const columns = Object.keys(rows[0]);
  return <div className="rows"><table><thead><tr>{columns.map(column => <th key={column}>{column}</th>)}</tr></thead>
    <tbody>{rows.slice(0, 20).map((row, index) => <tr key={index}>{columns.map(column => <td key={column}>{row[column] == null ? 'NULL' : String(row[column])}</td>)}</tr>)}</tbody>
  </table></div>;
}

function Message({ item }) {
  return <article className={`msg ${item.kind}${item.error ? ' error' : ''}`}>
    <div className="message-body">
      {item.kind === 'bot' ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text}</ReactMarkdown> : item.text}
    </div>
    {item.sql && <pre className="sql">{item.sql}</pre>}
    <ResultsTable rows={item.rows} />
  </article>;
}

export default function App() {
  const [messages, setMessages] = useState([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [chatPhase, setChatPhase] = useState('documents');
  const [recording, setRecording] = useState(false);
  const [voiceLanguage, setVoiceLanguage] = useState('en-IN');
  const [voiceError, setVoiceError] = useState('');
  const recognitionRef = useRef(null);
  const voiceTranscriptRef = useRef('');
  const voiceBaseRef = useRef('');
  const chatProgressRef = useRef(null);
  const [health, setHealth] = useState({ state: 'checking', model: '' });
  const [vectorHealth, setVectorHealth] = useState({ state: 'checking', collection: '' });
  const [page, setPage] = useState('chat');
  const inputRef = useRef(null);
  const listRef = useRef(null);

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

  function startVoiceSearch() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceError('Voice search is not supported by this browser. Try Chrome or Edge.');
      return;
    }
    setVoiceError('');
    voiceBaseRef.current = question.trim();
    voiceTranscriptRef.current = '';
    const recognition = new SpeechRecognition();
    recognition.lang = voiceLanguage;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => setRecording(true);
    recognition.onresult = event => {
      voiceTranscriptRef.current = Array.from(event.results).map(result => result[0].transcript).join(' ').trim();
      const combined = [voiceBaseRef.current, voiceTranscriptRef.current].filter(Boolean).join(' ');
      setQuestion(combined);
    };
    recognition.onerror = event => {
      const message = event.error === 'not-allowed' || event.error === 'service-not-allowed'
        ? 'Microphone access was blocked. Allow microphone access in your browser and try again.'
        : event.error === 'no-speech' ? 'No speech was detected. Try again.' : 'Voice search could not start. Try again.';
      setVoiceError(message);
    };
    recognition.onend = () => {
      setRecording(false);
      recognitionRef.current = null;
      const combined = [voiceBaseRef.current, voiceTranscriptRef.current].filter(Boolean).join(' ').trim();
      if (combined) submit({ preventDefault() {} }, combined);
      else if (!voiceError) setVoiceError('No speech was detected. Try again.');
    };
    recognitionRef.current = recognition;
    try { recognition.start(); }
    catch { setRecording(false); recognitionRef.current = null; setVoiceError('Voice search could not start. Try again.'); }
  }

  useEffect(() => () => recognitionRef.current?.stop(), []);

  async function submit(event, spokenText) {
    event.preventDefault();
    const message = String(spokenText ?? question).trim();
    if (!message || busy) return;
    setMessages(current => [...current, { kind: 'user', text: message }]);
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
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, jobId, responseLanguage: voiceLanguage })
      });
      const data = await response.json().catch(() => ({
        error: `The chat server returned an unreadable response (HTTP ${response.status}). Please retry.`
      }));
      setMessages(current => [...current, {
        kind: 'bot', text: data.answer || data.error || 'No response received.',
        error: !response.ok || Boolean(data.error), sql: data.sql, rows: data.rows
      }]);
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
  return <main className="app">
    <header className="top">
      <div className="brand"><div className="logo" aria-hidden="true">⌕</div><div><h1>Database Chat</h1><div className="sub">Ask questions about your HMI MES data</div></div></div>
      <div className="status"><span className={`dot ${health.state === 'ok' ? 'ok' : ''}`} /><span>{health.state === 'checking' ? 'Checking connections…' : health.state === 'ok' ? `Connected · ${health.model}` : 'Database connection unavailable'}</span></div>
      <nav className="main-nav" aria-label="Main navigation">
        <button className={page === 'chat' ? 'active' : ''} onClick={() => setPage('chat')}>Chat</button>
        <button className={page === 'upload' ? 'active' : ''} onClick={() => setPage('upload')}>Upload documents</button>
      </nav>
    </header>
    {page === 'upload' ? <UploadPage vectorHealth={vectorHealth} /> : <>
    <section className="messages" ref={listRef} aria-live="polite">
      {!hasMessages && <div className="welcome"><div className="big" aria-hidden="true">◉</div><h2>What would you like to know?</h2><p>Ask a question in plain language. I’ll look up the matching records and explain what I find.</p><div className="examples">{examples.map(example => <button className="chip" key={example} onClick={() => { setQuestion(example); inputRef.current?.focus(); }}>{example}</button>)}</div></div>}
      {messages.map((item, index) => <Message item={item} key={index} />)}
      {busy && <div className="msg bot chat-progress" role="status" aria-live="polite">
        <span className="chat-spinner" aria-hidden="true" />
        <div>
          <strong>{chatPhase === 'translating' ? 'Translating your question' : chatPhase === 'documents' ? 'Searching uploaded documents' : chatPhase === 'database' ? 'Checking the database' : chatPhase === 'generating' ? 'Preparing your answer' : 'Working…'}</strong>
          <div className="chat-progress-steps">
            <span className={chatPhase === 'documents' ? 'active' : 'done'}>Documents</span>
            <span className={chatPhase === 'database' ? 'active' : ['generating', 'complete'].includes(chatPhase) ? 'done' : ''}>Database</span>
            <span className={chatPhase === 'generating' ? 'active' : chatPhase === 'complete' ? 'done' : ''}>Answer</span>
          </div>
        </div>
      </div>}
    </section>
    <form className="composer" onSubmit={submit}>
      <input ref={inputRef} value={question} onChange={event => setQuestion(event.target.value)} autoComplete="off" placeholder="Ask a question about your data…" maxLength={2000} aria-label="Question" />
      <select className="voice-language" value={voiceLanguage} onChange={event => setVoiceLanguage(event.target.value)} disabled={recording || busy} aria-label="Voice search language">
        <option value="en-IN">English</option>
        <option value="hi-IN">हिन्दी</option>
        <option value="ta-IN">தமிழ்</option>
      </select>      <button type="button" className={`voice-button${recording ? ' recording' : ''}`} onClick={() => recording ? recognitionRef.current?.stop() : startVoiceSearch()} disabled={busy} aria-label={recording ? 'Stop voice recording' : 'Start voice search'} aria-pressed={recording} title={recording ? 'Stop recording' : 'Search by voice'}>{recording ? '■' : '🎙'}</button>
      <button className="send" disabled={busy || !question.trim()}>{busy ? 'Sending…' : 'Send'}</button>
      {recording && <div className="voice-status" role="status">Listening… speak your question.</div>}
      {voiceError && <div className="voice-error" role="status">{voiceError}</div>}
    </form>
    <div className="fine">Results come directly from your connected database.</div>
    </>}
  </main>;
}
