import { useEffect, useRef, useState } from 'react';
import type { IsolationPlan } from '../../../../src/engine';
import {
  activeGrounds,
  groundBlocker,
  notDeadStop,
  testBlocker,
  type Readiness,
  type TestPointStatus,
} from '../../../../src/shared/readiness';
import type {
  DeadTestResult,
  GroundRecord,
  JobRecord,
  JobSnapshot,
} from '../../../../src/shared/types';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';
import { sendJobAction } from './actionBanner';
import { deviceLabel } from './deviceLabel';
import { EnergyPill } from './EnergyPill';
import { When } from './When';

interface TestGroundsTabProps {
  snapshot: JobSnapshot;
  job: JobRecord;
  plan: IsolationPlan;
  readiness: Readiness;
  /** Shows the work order a write returned. */
  onSaved: (snapshot: JobSnapshot) => void;
  onReload: () => Promise<JobSnapshot | null>;
}

const firstUnproven = (points: readonly TestPointStatus[]) =>
  (points.find((point) => point.status !== 'dead') ?? points[0])?.deviceId ?? '';

/** Screen 12, test and grounds: prove every device in the zone dead, then ground it. */
export function TestGroundsTab({
  snapshot,
  job,
  plan,
  readiness,
  onSaved,
  onReload,
}: TestGroundsTabProps) {
  const { role, devices, people } = snapshot;
  const { cutPoints, testPoints, status } = readiness;
  // Kept until the user changes it or records here. A background refresh must not move
  // it, or a result could land on equipment nobody tested.
  const [chosen, setChosen] = useState<string>(() => firstUnproven(testPoints));
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [notice, setNotice] = useState<{ text: string; version: number } | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  /** What to focus once the buttons have changed. */
  const nextFocusRef = useRef<string | null>(null);

  useEffect(() => {
    const selector = nextFocusRef.current;
    if (pending !== null || selector === null) return;
    nextFocusRef.current = null;
    (sectionRef.current?.querySelector<HTMLElement>(selector) ?? headingRef.current)?.focus();
  }, [pending, snapshot]);

  const canAct = role !== 'Viewer';
  const busy = pending !== null;
  const nameOf = (id: string) => people[id] ?? 'Former user';
  const location = testPoints.some((point) => point.deviceId === chosen)
    ? chosen
    : firstUnproven(testPoints);

  const grounds = activeGrounds(snapshot.grounds);
  const testsBlocked = testBlocker(readiness, grounds.length);
  const groundsBlocked = groundBlocker(readiness);
  const stop = notDeadStop(testPoints);
  const strayGrounds = grounds.filter(
    (ground) => !plan.groundLocations.includes(ground.location),
  );
  const groundsAt = (id: string) => grounds.filter((ground) => ground.location === id);
  const ungrounded = plan.groundLocations.filter((id) => groundsAt(id).length === 0);
  const lockedCount = cutPoints.filter(
    (point) => point.open && point.lockedBy.length > 0,
  ).length;
  const allCrewLocked =
    lockedCount === cutPoints.length &&
    job.crew.length > 0 &&
    cutPoints.every((point) =>
      job.crew.every((member) => point.lockedBy.includes(member.accountId)),
    );

  const act = async (
    key: string,
    action: string,
    payload: Record<string, unknown>,
    failTitle: string,
    doneText: string,
    onDone?: (saved: JobSnapshot) => void,
  ) => {
    if (busy) return;
    setPending(key);
    setBanner(null);
    setNotice(null);
    const failure = await sendJobAction(
      action,
      { ...payload, version: job.version },
      failTitle,
      (saved) => {
        onSaved(saved);
        setNotice({ text: doneText, version: saved.job?.version ?? 0 });
        onDone?.(saved);
      },
    );
    setBanner(failure);
    setPending(null);
  };

  const record = (result: DeadTestResult) => {
    nextFocusRef.current = `[data-testid="record-${result}"]`;
    void act(
      result,
      'recordTest',
      { location, result },
      'Test not recorded',
      `${result === 'dead' ? 'DEAD' : 'NOT DEAD'} recorded at ${deviceLabel(devices, location)}.`,
      (saved) =>
        setChosen(
          result === 'dead'
            ? firstUnproven(saved.readiness?.testPoints ?? [])
            : location,
        ),
    );
  };

  const applyGround = (id: string) => {
    nextFocusRef.current = `[data-ground="${CSS.escape(id)}"] button`;
    void act(
      `apply-${id}`,
      'applyGround',
      { location: id },
      'Ground not applied',
      `Ground is on at ${deviceLabel(devices, id)}.`,
    );
  };

  const removeGround = (ground: GroundRecord) => {
    nextFocusRef.current = `[data-ground="${CSS.escape(ground.location)}"] button`;
    void act(
      `remove-${ground.id}`,
      'removeGround',
      { groundId: ground.id },
      'Ground not removed',
      `Ground is off at ${deviceLabel(devices, ground.location)}.`,
    );
  };

  const testLine = ({ status: result, latest }: TestPointStatus) => {
    if (!latest) return 'Not tested';
    return (
      <>
        {latest.result === 'dead' ? 'Dead' : 'Not dead'} - {nameOf(latest.accountId)} -{' '}
        <When at={latest.recordedAt} />
        {result === 'outdated'
          ? '. No longer counts: the network or locks changed after this test. Test again.'
          : null}
      </>
    );
  };

  /** Every side a ground set covers: one connection per neighbour outside the work zone. */
  const groundSides = (id: string): string | null => {
    const zoneIds = new Set(job.zone?.deviceIds ?? []);
    const sides = snapshot.links
      .filter((link) => link.from === id || link.to === id)
      .map((link) => (link.from === id ? link.to : link.from))
      .filter((other) => !zoneIds.has(other));
    if (sides.length === 0) return null;
    return `Covers every side: ${sides
      .map((other) => `toward ${deviceLabel(devices, other)}`)
      .join(', ')}.`;
  };
  const sidesNote = (id: string) => {
    const text = groundSides(id);
    return text ? (
      <span className="db-ground-sides" data-testid={`ground-sides-${id}`}>
        {text}
      </span>
    ) : null;
  };

  const groundLine = (ground: GroundRecord) => (
    <li key={ground.id} className="db-record" data-ground={ground.location}>
      <span className="db-record-text db-panel-text">
        <strong>{deviceLabel(devices, ground.location)}</strong>
        {sidesNote(ground.location)}
        <span>
          Applied by {nameOf(ground.appliedBy)} <When at={ground.appliedAt} />
        </span>
      </span>
      {canAct ? (
        <button
          type="button"
          className="db-btn db-btn-subtle db-btn-small"
          aria-label={`Remove ground at ${deviceLabel(devices, ground.location)}`}
          aria-disabled={busy}
          onClick={() => removeGround(ground)}
          data-testid={`remove-ground-${ground.location}`}
        >
          {pending === `remove-${ground.id}` ? 'Removing...' : 'Remove ground'}
        </button>
      ) : null}
    </li>
  );

  return (
    <section
      ref={sectionRef}
      className="db-panel-section db-locks"
      data-testid="test-grounds-tab"
    >
      <div className="db-panel-heading-row">
        <h2 ref={headingRef} tabIndex={-1} className="db-panel-heading">
          Test for dead and grounds
        </h2>
        <span className="db-panel-status" data-testid="tests-cut-points">
          {cutPoints.length > 0
            ? `Cut points: ${lockedCount}/${cutPoints.length} LOCKED${
                allCrewLocked ? ' (all crew locked)' : ''
              }`
            : null}
        </span>
      </div>

      <div className="db-panel-heading-row">
        <h3 className="db-panel-subheading">Test for dead</h3>
        <span className="db-panel-status" data-testid="tests-status">
          Status: <EnergyPill state={status} />
        </span>
      </div>
      {stop ? (
        <p className="db-panel-text db-panel-stop" role="alert" data-testid="not-dead-stop">
          {stop}
        </p>
      ) : null}
      {testsBlocked ? (
        <p className="db-panel-text" data-testid="test-blocked">
          {testsBlocked}
        </p>
      ) : null}
      <ul className="db-record-list" data-testid="test-results">
        {testPoints.map((point) => (
          <li
            key={point.deviceId}
            className="db-record"
            data-testid={`test-${point.deviceId}`}
            data-test-status={point.status}
          >
            <span className="db-record-text db-panel-text">
              <strong>{deviceLabel(devices, point.deviceId)}</strong>
              <span>{testLine(point)}</span>
            </span>
          </li>
        ))}
      </ul>
      {canAct && !testsBlocked ? (
        <div className="db-test-form">
          {testPoints.length > 1 ? (
            <>
              <label className="db-field-label" htmlFor="db-test-location">
                Location
              </label>
              <select
                id="db-test-location"
                className="db-input db-select"
                value={location}
                disabled={busy}
                onChange={(event) => setChosen(event.target.value)}
                data-testid="test-location"
              >
                {testPoints.map((point) => (
                  <option key={point.deviceId} value={point.deviceId}>
                    {deviceLabel(devices, point.deviceId)}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <p className="db-panel-text">
              <strong>Location:</strong> {deviceLabel(devices, location)}
            </p>
          )}
          <div className="db-test-results">
            {(['dead', 'not_dead'] as const).map((result) => {
              const text = result === 'dead' ? 'Record DEAD' : 'Record NOT DEAD';
              return (
                <button
                  key={result}
                  type="button"
                  className="db-btn db-btn-subtle"
                  aria-label={`${text} at ${deviceLabel(devices, location)}`}
                  aria-disabled={busy}
                  onClick={() => record(result)}
                  data-testid={`record-${result}`}
                >
                  {pending === result ? 'Recording...' : text}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <h3 className="db-panel-subheading">Grounds</h3>
      {groundsBlocked && grounds.length === 0 ? (
        <p className="db-panel-text" data-testid="grounds-blocked">
          {stop ? 'Do not ground until a new test is DEAD.' : groundsBlocked}
        </p>
      ) : null}
      {groundsBlocked && grounds.length > 0 ? (
        <p className="db-panel-warning" data-testid="grounds-unproven">
          Grounds are on, but the work zone is not proven dead. Do not start work.
        </p>
      ) : null}
      <ul className="db-record-list" data-testid="ground-list">
        {plan.groundLocations.map((id) => {
          const applied = groundsAt(id);
          if (applied.length > 0) return applied.map(groundLine);
          return (
            <li key={id} className="db-record" data-ground={id}>
              <span className="db-record-text db-panel-text">
                <strong>{deviceLabel(devices, id)}</strong>
                {sidesNote(id)}
                <span>Not applied</span>
              </span>
              {canAct && !groundsBlocked ? (
                <button
                  type="button"
                  className={`db-btn db-btn-small ${
                    id === ungrounded[0] ? 'db-btn-primary' : 'db-btn-subtle'
                  }`}
                  aria-label={`Apply ground at ${deviceLabel(devices, id)}`}
                  aria-disabled={busy}
                  onClick={() => applyGround(id)}
                  data-testid={`apply-ground-${id}`}
                >
                  {pending === `apply-${id}` ? 'Applying...' : 'Apply ground'}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {strayGrounds.length > 0 ? (
        <div className="db-panel-section" data-testid="stray-grounds">
          <h3 className="db-panel-subheading">Grounds outside this plan</h3>
          <p className="db-panel-text">
            These are not ground locations of the current plan. Remove them.
          </p>
          <ul className="db-record-list">{strayGrounds.map(groundLine)}</ul>
        </div>
      ) : null}
      {status === 'PROVEN_DEAD' && ungrounded.length === 0 ? (
        <p className="db-panel-text db-panel-done" data-testid="zone-grounded">
          Zone is proven dead and grounded.
        </p>
      ) : null}

      <StatusBanner
        banner={banner}
        onReload={() => {
          void onReload().then((loaded) => {
            if (loaded) setBanner(null);
          });
        }}
        onDismiss={() => setBanner(null)}
      />
      <p className="db-panel-note" role="status" data-testid="tests-notice">
        {/* Only true until the work order changes again. */}
        {notice?.version === job.version ? notice.text : ''}
      </p>
    </section>
  );
}
