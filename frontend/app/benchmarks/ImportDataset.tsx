import React from "react";
import { Button } from "../../shared/ui/ui";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { type Benchmark, importBenchmark } from "./api";

export function ImportDataset({
  org,
  disabled,
  remember,
  setError,
}: {
  org: string;
  disabled: boolean;
  remember: (entry: Benchmark) => void;
  setError: (message: string | null) => void;
}) {
  const [showImport, setShowImport] = React.useState(false);
  const titleId = React.useId();
  const choose = React.useRef<HTMLButtonElement>(null);
  const closeImport = () => setShowImport(false);
  const picker = React.useRef<HTMLInputElement>(null);
  const [progress, setProgress] = React.useState<number>();
  const upload = async (file: File) => {
    setProgress(0);
    setError(null);
    try {
      remember(await importBenchmark(org, file, setProgress));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Import failed");
    } finally {
      setProgress(undefined);
    }
  };
  return (
    <>
      <Button
        disabled={progress !== undefined || disabled}
        aria-haspopup="dialog"
        onClick={() => setShowImport(true)}
      >
        {progress !== undefined ? `Importing… ${progress}%` : "Import Private Dataset"}
      </Button>

      {showImport && (
        <Dialog
          size="small"
          initialFocus={choose}
          onDismiss={closeImport}
          aria-labelledby={titleId}
        >
          <DialogHeader title="Import Private Dataset" titleId={titleId} onClose={closeImport} />
          <DialogBody>
            <p className="text-sm leading-6 text-muted-foreground">
              Choose a <code>.tar.gz</code> or <code>.tgz</code> archive up to 2 GiB. Put{" "}
              <code>dataset.toml</code> and one folder per task at the root of the archive.
            </p>
            <p className="text-sm">Only members of this workspace can access the dataset.</p>
          </DialogBody>
          <input
            hidden
            ref={picker}
            type="file"
            accept=".tar.gz,.tgz"
            aria-label="Harbor Dataset Archive"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (!file) return;
              closeImport();
              void upload(file);
            }}
          />
          <DialogFooter>
            <Button onClick={closeImport}>Cancel</Button>
            <Button ref={choose} variant="primary" onClick={() => picker.current?.click()}>
              Choose Archive
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
