import { useCallback, useEffect, useRef, useState } from 'react';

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
    <div>{item.text}</div>
    {item.sql && <pre className="sql">{item.sql}</pre>}
    <ResultsTable rows={item.rows} />
  </article>;
}

export default function App() {
  const [messages, setMessages] = useState([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState({ state: 'checking', model: '' });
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
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [messages, busy]);

  async function submit(event) {
    event.preventDefault();
    const message = question.trim();
    if (!message || busy) return;
    setMessages(current => [...current, { kind: 'user', text: message }]);
    setQuestion('');
    setBusy(true);
    try {
      const response = await fetch('/api/chat', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message })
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
    </header>
    <section className="messages" ref={listRef} aria-live="polite">
      {!hasMessages && <div className="welcome"><div className="big" aria-hidden="true">◉</div><h2>What would you like to know?</h2><p>Ask a question in plain language. I’ll look up the matching records and explain what I find.</p><div className="examples">{examples.map(example => <button className="chip" key={example} onClick={() => { setQuestion(example); inputRef.current?.focus(); }}>{example}</button>)}</div></div>}
      {messages.map((item, index) => <Message item={item} key={index} />)}
      {busy && <div className="msg bot typing">Looking up your data…</div>}
    </section>
    <form className="composer" onSubmit={submit}>
      <input ref={inputRef} value={question} onChange={event => setQuestion(event.target.value)} autoComplete="off" placeholder="Ask a question about your data…" maxLength={2000} aria-label="Question" />
      <button className="send" disabled={busy || !question.trim()}>{busy ? 'Sending…' : 'Send'}</button>
    </form>
    <div className="fine">Results come directly from your connected database.</div>
  </main>;
}
