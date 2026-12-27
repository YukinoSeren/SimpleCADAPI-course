import { useLayoutEffect, useRef, type RefObject } from 'react';
import { t } from '../../i18n';
import { exportCoursePng, type PngHost } from './export';

type Editor = Pick<PngHost, 'preview' | 'tools'> & {
  viewRef: RefObject<PngHost['view'] | null>;
  notebook: string | null;
  enabled: boolean;
  recordBusy: RefObject<boolean>;
  importId(): number | null;
};

/** The editor owns the active document. Never let an old callback deliver a file to a replacement view. */
export function useCoursePng({ viewRef, notebook, enabled, preview, recordBusy, importId, tools }: Editor) {
  const generation = useRef(0);
  const restoring = useRef<{ viewport: number; frame: number } | null>(null);
  useLayoutEffect(() => () => { generation.current++; }, [notebook, enabled]);

  // IA-05 can complete a restore (or rollback) before its first redraw. This matters even for an empty note list.
  function beforeRestore() {
    const frame = viewRef.current?.engine.presentedFrame;
    restoring.current = frame ? { viewport: frame.viewportGeneration, frame: frame.frameId } : null;
  }

  async function download() {
    const view = viewRef.current;
    if (!enabled || !notebook || !view) throw new Error(t('Wait for the code editor viewport to be ready, then retry.'));
    if (recordBusy.current) throw new Error(t('Wait for the inspection record operation to finish, then export again.'));
    const last = restoring.current;
    const shown = view.engine.presentedFrame;
    if (last && shown?.viewportGeneration === last.viewport && shown.frameId <= last.frame) {
      throw new Error(t('Wait for the restored view to appear, then export again.'));
    }
    const session = generation.current;
    const operation = importId();
    await exportCoursePng({
      view, preview, tools,
      current: () => viewRef.current === view && view.engine.domElement.isConnected
        && generation.current === session && operation === importId() && !recordBusy.current,
    });
  }

  return { beforeRestore, download };
}
