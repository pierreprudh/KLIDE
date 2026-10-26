import React from 'react';
import { createRoot } from 'react-dom/client';
import './memory-animation.css';

function MemoryAnimation() {
  return (
    <main className="memory-stage" aria-label="A shared note edited into durable project memory">
      <svg className="memory-typography" viewBox="0 0 620 760" role="img" aria-labelledby="title description">
        <title id="title">A working note becomes a lasting lesson</title>
        <desc id="description">An editorial note is drafted across conversations, annotated and refined, then saved as project memory.</desc>

        <g className="folio-meta">
          <text className="folio-kicker" x="72" y="101">FIELD NOTE <tspan className="folio-accent">NO. 04</tspan></text>
          <text className="folio-date" x="548" y="101" textAnchor="end">IN PROGRESS</text>
          <path className="folio-rule" d="M72 119 H548" />
        </g>

        <g className="draft-page">
          <text className="draft-label" x="72" y="163">01 <tspan className="draft-label-text">CAPTURED IN CONVERSATION</tspan></text>
          <text className="draft-heading" x="72" y="220">Reconnects should</text>
          <text className="draft-heading" x="72" y="260">pick up where we left off.</text>
          <path className="type-caret" d="M454 231 V263" />

          <text className="draft-label second-label" x="72" y="328">02 <tspan className="draft-label-text">ADDED FROM ANOTHER SESSION</tspan></text>
          <text className="draft-copy draft-a" x="72" y="366">Resume from the last acknowledged</text>
          <text className="draft-copy draft-b" x="72" y="391">cursor, and replay a completed result once.</text>
          <path className="annotation-rule" pathLength="1" d="M72 408 H489" />

          <g className="margin-note">
            <path className="annotation-bracket" d="M72 432 V480 H84" />
            <text className="margin-kicker" x="96" y="449">USEFUL DETAIL</text>
            <text className="margin-copy" x="96" y="472">One writer owns the cursor.</text>
          </g>

          <path className="page-rule" d="M72 522 H548" />
          <text className="page-source" x="72" y="548">FOUNDATIONS <tspan className="folio-accent">·</tspan> SHARED WORKING CONTEXT</text>
          <text className="page-source provider-source" x="548" y="548" textAnchor="end">ALL PROVIDERS</text>
        </g>

        <g className="edit-pass">
          <path className="edit-stroke" pathLength="1" d="M72 233 C170 221 311 222 465 235" />
          <path className="edit-tick" d="M462 227 l9 9 -9 9" />
          <text className="edit-caption" x="472" y="211">CLARIFIED</text>
          <circle className="proof-dot" cx="545" cy="548" r="4" />
        </g>

        <g className="memory-outcome">
          <path className="memory-rule" pathLength="1" d="M72 601 H548" />
          <text className="memory-label" x="72" y="637">PROJECT MEMORY <tspan className="folio-accent">/</tspan> REVIEWED</text>
          <text className="memory-statement" x="72" y="680">Resume from a stable cursor.</text>
          <text className="memory-foot" x="72" y="711">A lesson for the next conversation.</text>
          <path className="saved-check" d="M533 666 l6 6 12-15" />
          <circle className="saved-ring" cx="539" cy="666" r="17" />
        </g>
      </svg>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<MemoryAnimation />);
