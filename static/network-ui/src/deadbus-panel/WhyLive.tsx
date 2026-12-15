import { notDeadStop, type Readiness } from '../../../../src/shared/readiness';
import type { JobSnapshot, JobZone } from '../../../../src/shared/types';
import { PanelDiagram } from './PanelDiagram';

interface WhyLiveProps {
  snapshot: JobSnapshot;
  zone: JobZone;
  readiness: Readiness;
}

/** Screen 11: the one path that keeps the work zone live, in words and on the diagram. */
export function WhyLive({ snapshot, zone, readiness }: WhyLiveProps) {
  const { live, planCurrent, ready, nextStep, cutPoints } = readiness;
  const stop = notDeadStop(readiness.testPoints);
  const cutPoint = cutPoints.find((point) => point.deviceId === live?.cutPointId);

  return (
    <section className="db-panel-section" data-testid="why-live">
      <h3 className="db-panel-subheading">Why is it live?</h3>
      {live ? (
        <>
          <p className="db-panel-text db-panel-lead" data-testid="why-live-text">
            {live.text}
          </p>
          {live.kind === 'stored' ? (
            <p className="db-panel-text">
              It counts as live until every cut point is open and locked.
            </p>
          ) : (
            <p className="db-panel-text" data-testid="why-live-path">
              <strong>
                {live.kind === 'could_close'
                  ? 'Path that could become live:'
                  : 'Live path:'}
              </strong>{' '}
              {live.path.summary}
            </p>
          )}
          {cutPoint ? (
            <p className="db-panel-text">
              <strong>Cut point on this path:</strong> {cutPoint.name}
            </p>
          ) : null}
        </>
      ) : (
        <p className="db-panel-text db-panel-lead" data-testid="why-live-text">
          {planCurrent
            ? 'No energized path reaches the work zone.'
            : 'No energized path was found, but the network changed after this plan was made.'}
        </p>
      )}
      {!live && stop ? (
        <p className="db-panel-text db-panel-stop" data-testid="why-live-not-dead">
          The last test was not dead, so a source may be missing from this diagram.
        </p>
      ) : null}
      <PanelDiagram
        snapshot={snapshot}
        zoneDeviceIds={zone.deviceIds}
        highlightPath={live?.path}
      />
      <p className="db-panel-text" data-testid="next-step">
        <strong>Next step:</strong>{' '}
        {live || ready || stop || !planCurrent
          ? nextStep
          : 'Confirm all locks, test for dead and apply grounds before moving to Ready to work.'}
      </p>
    </section>
  );
}
