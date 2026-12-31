import { useRef, useState } from 'react';

const acceptedTypes = '.pdf,.docx,.txt,.md';

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export default function UploadPage({ vectorHealth }) {
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const inputRef = useRef(null);

  function chooseFiles(fileList) {
    setFiles(Array.from(fileList || []));
    setResult(null);
  }

  async function upload(event) {
    event.preventDefault();
    if (!files.length || busy) return;
    const formData = new FormData();
    files.forEach(file => formData.append('files', file));
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/documents/upload', { method: 'POST', body: formData });
      const data = await response.json().catch(() => ({ error: `Upload failed (HTTP ${response.status}).` }));
      setResult(response.ok
        ? { ok: true, text: `Saved ${data.files.length} document${data.files.length === 1 ? '' : 's'} as ${data.chunksAdded} searchable chunks in “${data.collection}”.` }
        : { ok: false, text: data.error || 'Could not save the documents.' });
      if (response.ok) {
        setFiles([]);
        if (inputRef.current) inputRef.current.value = '';
      }
    } catch {
      setResult({ ok: false, text: 'Could not reach the app server. Check that it is running, then retry.' });
    } finally {
      setBusy(false);
    }
  }

  return <section className="upload-page">
    <div className="upload-heading">
      <div><p className="eyebrow">KNOWLEDGE BASE</p><h2>Upload documents</h2><p className="upload-lead">Add files to Chroma so their text can be searched by meaning.</p></div>
      <div className={`vector-badge ${vectorHealth.state}`}><span className={`dot ${vectorHealth.state === 'ok' ? 'ok' : ''}`} />{vectorHealth.state === 'checking' ? 'Checking Chroma…' : vectorHealth.state === 'ok' ? `Chroma ready · ${vectorHealth.collection}` : 'Chroma unavailable'}</div>
    </div>

    <form className="upload-card" onSubmit={upload}>
      <label className="dropzone" htmlFor="document-files">
        <span className="upload-icon" aria-hidden="true">↑</span>
        <strong>Choose documents to upload</strong>
        <span>PDF, DOCX, TXT, or Markdown · up to 10 MB each · 10 files at a time</span>
        <input ref={inputRef} id="document-files" className="file-input" type="file" accept={acceptedTypes} multiple onChange={event => chooseFiles(event.target.files)} />
      </label>

      {files.length > 0 && <div className="file-list" aria-live="polite">
        {files.map((file, index) => <div className="file-row" key={`${file.name}-${file.lastModified}-${index}`}><span className="file-type">{file.name.split('.').pop().toUpperCase()}</span><span className="file-name" title={file.name}>{file.name}</span><span className="file-size">{formatSize(file.size)}</span></div>)}
      </div>}

      {result && <div className={`upload-result ${result.ok ? 'success' : 'failure'}`} role="status">{result.text}</div>}
      <div className="upload-actions"><p>Text is extracted and split into overlapping chunks before it is stored.</p><button className="send upload-button" disabled={!files.length || busy || vectorHealth.state !== 'ok'}>{busy ? 'Uploading and indexing…' : 'Upload documents'}</button></div>
    </form>

    <div className="upload-note"><strong>Where it goes</strong><span>Documents are stored in the <code>{vectorHealth.collection || 'uploaded_documents'}</code> collection on your local Chroma server. Scanned PDFs need OCR before upload.</span></div>
  </section>;
}
