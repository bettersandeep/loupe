import { Button, Modal, SegmentedControl, Textarea, TextInput } from '@mantine/core';
import { Award, Download, Lock, MapPin, Paperclip, SquareDashed } from 'lucide-react';
import { ICON, type CertificatePreview, type PinSeverity } from './shared';

interface ProofModalsProps {
  pendingBox: boolean;
  boxLabel: string;
  savingBox: boolean;
  onBoxLabelChange: (value: string) => void;
  onCloseBox: () => void;
  onConfirmBox: () => void;

  pendingPin: boolean;
  pinTitle: string;
  pinText: string;
  pinSeverity: PinSeverity;
  savingPin: boolean;
  onPinTitleChange: (value: string) => void;
  onPinTextChange: (value: string) => void;
  onPinSeverityChange: (value: PinSeverity) => void;
  onClosePin: () => void;
  onConfirmPin: () => void;

  certPreview: CertificatePreview | null;
  attachingCert: boolean;
  selfApprovalWarning?: boolean;
  onCloseCert: () => void;
  onDownloadCert: () => void;
  onAttachCert: () => void;
}

const MODAL_CLASSES = {
  content: 'studio-modal',
  header: 'studio-modal-header',
  body: 'studio-modal-body'
} as const;

const SEVERITY_OPTIONS = [
  { value: 'info', label: 'Info' },
  { value: 'change', label: 'Change' },
  { value: 'blocker', label: 'Blocker' }
];

/** Modals for creating a Lock Box, creating a Pin, and previewing the Approved Proof Certificate. */
export default function ProofModals({
  pendingBox,
  boxLabel,
  savingBox,
  onBoxLabelChange,
  onCloseBox,
  onConfirmBox,
  pendingPin,
  pinTitle,
  pinText,
  pinSeverity,
  savingPin,
  onPinTitleChange,
  onPinTextChange,
  onPinSeverityChange,
  onClosePin,
  onConfirmPin,
  certPreview,
  attachingCert,
  selfApprovalWarning = false,
  onCloseCert,
  onDownloadCert,
  onAttachCert
}: ProofModalsProps) {
  return (
    <>
      <Modal
        opened={pendingBox}
        onClose={() => {
          if (!savingBox) onCloseBox();
        }}
        title={
          <span className="modal-title">
            <SquareDashed size={16} strokeWidth={1.75} />
            New Legal Freeze-Magnet
          </span>
        }
        size={400}
        centered
        radius="lg"
        classNames={MODAL_CLASSES}
      >
        <div className="modal-stack">
          <p className="meta">A pixel change above 1.5% inside this box on any later version blocks publishing.</p>
          <TextInput
            data-autofocus
            label="Label"
            placeholder="e.g. FDIC disclaimer or $59/mo price badge"
            value={boxLabel}
            disabled={savingBox}
            onChange={(e) => onBoxLabelChange(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !savingBox) {
                e.preventDefault();
                onConfirmBox();
              }
            }}
          />
          <div className="modal-actions">
            <Button variant="default" onClick={onCloseBox} disabled={savingBox}>
              Cancel
            </Button>
            <Button leftSection={<Lock {...ICON} />} loading={savingBox} onClick={onConfirmBox}>
              Lock region
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        opened={pendingPin}
        onClose={() => {
          if (!savingPin) onClosePin();
        }}
        title={
          <span className="modal-title">
            <MapPin size={16} strokeWidth={1.75} />
            New pin
          </span>
        }
        size={420}
        centered
        radius="lg"
        classNames={MODAL_CLASSES}
      >
        <div className="modal-stack">
          <TextInput
            data-autofocus
            label="Title"
            placeholder="e.g. Fix CTA contrast"
            value={pinTitle}
            disabled={savingPin}
            onChange={(e) => onPinTitleChange(e.currentTarget.value)}
          />
          <Textarea
            label="Comment"
            placeholder="What needs to change?"
            autosize
            minRows={3}
            value={pinText}
            disabled={savingPin}
            onChange={(e) => onPinTextChange(e.currentTarget.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !savingPin) {
                e.preventDefault();
                onConfirmPin();
              }
            }}
          />
          <div>
            <span className="field-label">Severity</span>
            <SegmentedControl
              fullWidth
              size="xs"
              value={pinSeverity}
              disabled={savingPin}
              onChange={(v) => onPinSeverityChange(v as PinSeverity)}
              data={SEVERITY_OPTIONS}
            />
            <p className="meta">
              {pinSeverity === 'blocker'
                ? 'Blocker pins block the Publish Gate until resolved.'
                : pinSeverity === 'change'
                  ? 'Requests a change. Does not block publishing.'
                  : 'A note for the team. Does not block publishing.'}
            </p>
          </div>
          <div className="modal-actions">
            <Button variant="default" onClick={onClosePin} disabled={savingPin}>
              Cancel
            </Button>
            <Button loading={savingPin} onClick={onConfirmPin}>
              Save pin
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        opened={Boolean(certPreview)}
        onClose={() => {
          if (!attachingCert) onCloseCert();
        }}
        title={
          <span className="modal-title">
            <Award size={16} strokeWidth={1.75} />
            Approved proof certificate
            {certPreview && <span className="modal-title-meta">{certPreview.issueKey}</span>}
          </span>
        }
        size={720}
        centered
        radius="lg"
        classNames={MODAL_CLASSES}
      >
        {certPreview && (
          <div className="modal-stack">
            <img
              src={certPreview.dataUri}
              alt={`ProofLock certificate for ${certPreview.issueKey}`}
              className="cert-preview"
            />
            <dl className="cert-meta">
              <div>
                <dt>Work item</dt>
                <dd>{certPreview.issueKey}</dd>
              </div>
              <div>
                <dt>Verified Freeze-Magnets</dt>
                <dd>{certPreview.verifiedCount}</dd>
              </div>
              <div>
                <dt>Timestamp</dt>
                <dd>{certPreview.timestamp}</dd>
              </div>
              <div>
                <dt>Approver</dt>
                <dd>{certPreview.approverName}</dd>
              </div>
              <div>
                <dt>SHA-256</dt>
                <dd title={certPreview.sha256}>{certPreview.sha256.slice(0, 16)}...</dd>
              </div>
            </dl>
            {selfApprovalWarning && (
              <div className="sod-notice" role="note">
                Note: uploaded and approved by the same Jira account (enable Strict SoD to block).
              </div>
            )}
            <div className="modal-actions">
              <Button
                variant="default"
                leftSection={<Download {...ICON} />}
                onClick={onDownloadCert}
                disabled={attachingCert}
              >
                Download PNG
              </Button>
              <Button
                data-autofocus
                leftSection={<Paperclip {...ICON} />}
                loading={attachingCert}
                onClick={onAttachCert}
              >
                Attach to Jira issue
              </Button>
            </div>
            <p className="panel-note" style={{ textAlign: 'right' }}>
              If Jira's iframe blocks direct downloads, right-click the preview image to save or use Attach to Jira issue.
            </p>
          </div>
        )}
      </Modal>
    </>
  );
}
