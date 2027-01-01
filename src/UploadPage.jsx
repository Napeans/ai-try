import { useEffect, useRef, useState } from 'react';

const acceptedTypes = '.pdf,.docx,.txt,.md';

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export default function UploadPage({ vectorHealth, role }) {
  const [files, setFiles] = useState([]);
  const [expiresOn, setExpiresOn] = useState('');
  const [accessRole, setAccessRole] = useState('all');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [documents, setDocuments] = useState([]);
  const [documentsLoading, setDocumentsLoading] = useState(true);
  const [documentsError, setDocumentsError] = useState('');
  const [deletingId, setDeletingId] = useState(null);
  const [approvalId, setApprovalId] = useState(null);
  const inputRef = useRef(null);
  const requestRef = useRef(null);
  const pollRef = useRef(null);

  async function loadDocuments() {
    setDocumentsLoading(true);
    setDocumentsError('');
    try {
      const response = await fetch('/api/documents');
      const data = await response.json().catch(() => ({ error: 'Could not load uploaded documents.' }));
      if (!response.ok) throw new Error(data.error || 'Could not load uploaded documents.');
      setDocuments(data.documents || []);
    } catch (err) {
      setDocumentsError(err.message || 'Could not load uploaded documents.');
    } finally {
      setDocumentsLoading(false);
    }
  }

  useEffect(() => { loadDocuments(); }, []);

  const visibleDocuments = role === 'management'
    ? documents.filter(document => document.approved)
    : documents;

  async function deleteDocument(document) {
    if (!window.confirm(`Delete "${document.name}" and its ${document.chunks} searchable chunks?`)) return;
    setDeletingId(document.fileId);
    setDocumentsError('');
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(document.fileId)}`, { method: 'DELETE' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not delete the document.');
      setDocuments(current => current.filter(item => item.fileId !== document.fileId));
    } catch (err) {
      setDocumentsError(err.message || 'Could not delete the document.');
    } finally {
      setDeletingId(null);
    }
  }

  async function setDocumentApproval(document, approved) {
    setApprovalId(document.fileId);
    setDocumentsError('');
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(document.fileId)}/approval`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-user-role': role },
        body: JSON.stringify({ approved })
      });
      const data = await response.json().catch(() => ({ error: `Approval request failed (HTTP ${response.status}). Restart the app server if this API route was just added.` }));
      if (!response.ok) throw new Error(data.error || 'Could not update document approval.');
      setDocuments(current => current.map(item => item.fileId === document.fileId ? { ...item, approved } : item));
    } catch (err) {
      setDocumentsError(err.message || 'Could not update document approval.');
    } finally {
      setApprovalId(null);
    }
  }
  function chooseFiles(fileList) {
    setFiles(Array.from(fileList || []));
    setResult(null);
  }

  async function upload(event) {
    event.preventDefault();
    if (!files.length || busy) return;
    const formData = new FormData();
    files.forEach(file => formData.append('files', file));
    if (expiresOn) formData.append('expiresOn', expiresOn);
    formData.append('accessRole', accessRole);
    const jobId = crypto.randomUUID();
    setBusy(true);
    setProgress({ percent: 0, phase: 'uploading' });
    setResult(null);
    try {
      const { status, data } = await new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('POST', '/api/documents/upload');
        request.setRequestHeader('x-upload-id', jobId);
        requestRef.current = request;
        request.upload.onprogress = event => {
          if (!event.lengthComputable) return;
          const percent = Math.round((event.loaded / event.total) * 100);
          setProgress({ percent, phase: percent >= 100 ? 'extracting' : 'uploading' });
          if (percent >= 100 && !pollRef.current) {
            const poll = async () => {
              try {
                const response = await fetch(`/api/documents/upload-progress/${jobId}`);
                if (!response.ok) return;
                const job = await response.json();
                if (job.phase === 'indexing') {
                  setProgress({ percent: job.total ? Math.round(job.completed / job.total * 100) : 0, phase: 'indexing', completed: job.completed, total: job.total });
                } else if (job.phase === 'extracting') {
                  setProgress(current => current ? { ...current, phase: 'extracting' } : current);
                }
              } catch {}
            };
            pollRef.current = setInterval(poll, 500);
            poll();
          }
        };
        request.onload = () => {
          let body;
          try { body = JSON.parse(request.responseText); }
          catch { body = { error: `Upload failed (HTTP ${request.status}).` }; }
          resolve({ status: request.status, data: body });
        };
        request.onerror = () => reject(new Error('network'));
        request.onabort = () => reject(new Error('aborted'));
        request.onloadend = () => { if (requestRef.current === request) requestRef.current = null; };
        request.send(formData);
      });
      const ok = status >= 200 && status < 300;
      setResult(ok
        ? { ok: true, text: `Saved ${data.files.length} document${data.files.length === 1 ? '' : 's'} as ${data.chunksAdded} searchable chunks in “${data.collection}”.` }
        : { ok: false, text: data.error || 'Could not save the documents.' });
      if (ok) {
        setDocuments(current => {
          const updated = new Map(current.map(document => [document.fileId, document]));
          for (const file of data.files || []) updated.set(file.id, { fileId: file.id, name: file.name, chunks: file.chunks, uploadedAt: data.uploadedAt, expiresAt: data.expiresAt, accessRole, approved: false });
          return [...updated.values()].sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')));
        });
        setFiles([]);
        if (inputRef.current) inputRef.current.value = '';
      }
    } catch (err) {
      setResult(err.message === 'aborted'
        ? { ok: false, text: 'Upload canceled.' }
        : { ok: false, text: 'Could not reach the app server. Check that it is running, then retry.' });
    } finally {
      requestRef.current = null;
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = null;
      setBusy(false);
      setProgress(null);
    }
  }

  return <section className="upload-page">
    <div className="upload-heading">
      <div><p className="eyebrow">KNOWLEDGE BASE</p><h2>Upload documents</h2>
      </div>
      <div className={`vector-badge ${vectorHealth.state}`}><span className={`dot ${vectorHealth.state === 'ok' ? 'ok' : ''}`} />{vectorHealth.state === 'checking' ? 'Checking ' : vectorHealth.state === 'ok' ? ` ready · ${vectorHealth.collection}` : 'Pinecone unavailable'}</div>
    </div>

    <form className="upload-card" onSubmit={upload}>
      <label className="dropzone" htmlFor="document-files">
        <span className="upload-icon" aria-hidden="true">↑</span>
        <strong>Choose documents to upload</strong>
        <span>PDF, DOCX, TXT, or Markdown · up to 10 MB each · 10 files at a time</span>
        <input ref={inputRef} id="document-files" className="file-input" type="file" accept={acceptedTypes} multiple onChange={event => chooseFiles(event.target.files)} />
      </label>

      <label className="expiry-field" htmlFor="document-expires-on"><span><strong>Expiration date</strong><small>Optional. After this date, the document will be excluded from chat results.</small></span><input id="document-expires-on" type="date" min={new Date().toISOString().slice(0, 10)} value={expiresOn} onChange={event => setExpiresOn(event.target.value)} /></label>
      <label className="expiry-field" htmlFor="document-access"><span><strong>Document access</strong><small>Choose who can get answers from this document.</small></span><select id="document-access" value={accessRole} onChange={event => setAccessRole(event.target.value)}><option value="all">All roles</option><option value="management">Management only</option></select></label>

      {files.length > 0 && <div className="file-list" aria-live="polite">
        {files.map((file, index) => <div className="file-row" key={`${file.name}-${file.lastModified}-${index}`}><span className="file-type">{file.name.split('.').pop().toUpperCase()}</span><span className="file-name" title={file.name}>{file.name}</span><span className="file-size">{formatSize(file.size)}</span></div>)}
      </div>}

      {progress && <div className="upload-progress" role="status" aria-live="polite">
        <div className="upload-progress-label">
          <span>{progress.phase === 'uploading' ? 'Uploading files' : progress.phase === 'extracting' ? 'Reading document text' : `Indexing chunks (${progress.completed} of ${progress.total})`}</span>
          <span>{progress.phase === 'uploading' || progress.phase === 'indexing' ? `${progress.percent}%` : 'Working…'}</span>
        </div>
        <div className="upload-progress-track" role="progressbar" aria-label={progress.phase === 'uploading' ? 'Uploading files' : progress.phase === 'indexing' ? 'Indexing document chunks' : 'Reading document text'} aria-valuemin="0" aria-valuemax="100" {...(progress.phase !== 'extracting' ? { 'aria-valuenow': progress.percent } : {})}>
          <div className={`upload-progress-fill${progress.phase === 'uploading' ? '' : ' indexing'}`} style={{ width: progress.phase === 'extracting' ? '100%' : `${progress.percent}%` }} />
        </div>
        <button type="button" className="upload-cancel" onClick={() => requestRef.current?.abort()}>Cancel upload</button>
      </div>}
      {result && <div className={`upload-result ${result.ok ? 'success' : 'failure'}`} role="status">{result.text}</div>}
      <div className="upload-actions"><p>Text is extracted and split into overlapping chunks before it is stored.</p><button className="send upload-button" disabled={!files.length || busy || vectorHealth.state !== 'ok'}>{busy ? 'Uploading and indexing…' : 'Upload documents'}</button></div>
    </form>

    <section className="documents-card" aria-labelledby="uploaded-documents-heading">
      <div className="documents-heading">
        <div><h3 id="uploaded-documents-heading">Uploaded documents</h3><p>Review indexed files or remove a document and its chunks.</p></div>
        <button type="button" className="documents-refresh" onClick={loadDocuments} disabled={documentsLoading}>{documentsLoading ? 'Refreshing…' : 'Refresh'}</button>
      </div>
      {documentsError && <div className="documents-error" role="status">{documentsError}</div>}
      {documentsLoading ? <p className="documents-empty">Loading documents…</p> : visibleDocuments.length === 0 ? <p className="documents-empty">{role === 'management' && documents.length ? 'No approved documents yet.' : 'No uploaded documents yet.'}</p> : <div className="documents-list">
        {visibleDocuments.map(document => <div className="document-item" key={document.fileId}>
          <div className="document-info"><strong title={document.name}>{document.name}</strong><span>{document.chunks} searchable {document.chunks === 1 ? 'chunk' : 'chunks'}{document.uploadedAt ? ` · ${new Date(document.uploadedAt).toLocaleDateString()}` : ''}</span><span>Document access: {document.accessRole === 'management' ? 'Management only' : 'All roles'}</span><span className="document-expiry">Expiration date: {document.expiresAt ? new Date(document.expiresAt).toLocaleDateString() : 'No expiration'}</span></div>
          <span className={`approval-status${document.approved ? ' approved' : ''}`}>{document.approved ? 'Approved' : 'Pending approval'}</span>
          {role === 'admin' && <button type="button" className={`document-approve${document.approved ? ' revoke' : ''}`} onClick={() => setDocumentApproval(document, !document.approved)} disabled={Boolean(approvalId) || busy}>{approvalId === document.fileId ? 'Saving…' : document.approved ? 'Revoke' : 'Approve'}</button>}
          <button type="button" className="document-delete" onClick={() => deleteDocument(document)} disabled={Boolean(deletingId) || busy}>{deletingId === document.fileId ? 'Deleting…' : 'Delete'}</button>
        </div>)}
      </div>}
    </section>
  </section>;
}
