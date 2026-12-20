import { notDeadStop, type Readiness } from '../../../../src/shared/readiness';
import type { JobSnapshot, JobZone } from '../../../../src/shared/types';
import { stageNextStep, workStageOf } from '../../../../src/shared/workStage';
import { missingDevices } from './deviceLabel';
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
  const stage = workStageOf(snapshot.issueStatus);
  const missing = missingDevices(snapshot.devices, zone.deviceIds);
  const cutPoint = cutPoints.find((point) => point.deviceId === live?.cutPointId);

  return (
    <section className="db-panel-section" data-testid="why-live">
      <h3 className="db-panel-subheading">
        {live ? 'Why is it live?' : 'Is it live?'}
      </h3>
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
          {live.otherFeeds && live.otherFeeds.length > 0 ? (
            <div className="db-panel-text" data-testid="why-live-other-feeds">
              <strong>Other sources that also reach the work zone:</strong>
              <ul className="db-panel-list">
                {live.otherFeeds.map((feed) => (
                  <li key={feed.sourceId}>
                    {feed.summary}
                    {feed.backFeedVia
                      ? ` (back-feed through ${feed.backFeedVia})`
                      : ''}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {cutPoint ? (
            <p className="db-panel-text">
              <strong>Cut point on this path:</strong> {cutPoint.name}
            </p>
          ) : null}
        </>
      ) : (
        <p className="db-panel-text db-panel-lead" data-testid="why-live-text">
          {missing.length > 0
            ? `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} no longer in the network. Choose the work zone again before trusting any status.`
            : planCurrent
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
        {stage !== 'isolation'
          ? stageNextStep(stage, readiness, snapshot.restoreGate)
          : live || ready || stop || !planCurrent
            ? nextStep
            : 'Confirm all locks, test for dead and apply grounds before moving to Ready to work.'}
      </p>
    </section>
  );
}
