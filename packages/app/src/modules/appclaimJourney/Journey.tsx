import { useEffect, useRef, useState } from 'react';
import { Button, Paper, Typography } from '@material-ui/core';

export type JourneyRequest = {
  appName: string;
  group: string;
  size: 'S' | 'M' | 'L';
  services: Array<{
    name: string;
    port: number;
    replicas?: number;
    build: { enabled: boolean; context: string };
  }>;
  database?: { enabled: boolean; engine: 'postgresql' };
  messaging?: { enabled: boolean; subjects: string[] };
};
export type JourneyPreview = {
  expectedPreviewDigest: string;
  review: {
    version: number;
    actor: string;
    group: string;
    team: string;
    request: JourneyRequest;
    normalized: {
      services: Array<{
        name: string;
        port: number;
        image?: string;
        replicas: number;
        replicaSource: string;
        build: { enabled: boolean; context?: string };
      }>;
      database?: unknown;
      messaging?: unknown;
    };
    managed: Record<string, unknown>;
    target: {
      server: string;
      owner: string;
      repository: string;
      base: string;
      branch: string;
      path: string;
    };
  };
};
export type JourneyApi = {
  options(): Promise<{ groups: Array<{ ref: string; team: string }> }>;
  preview(request: JourneyRequest): Promise<JourneyPreview>;
  submit(preview: JourneyPreview): Promise<string>;
  observe(
    taskId: string,
    update: (value: { status: string; pullRequestUrl?: string }) => void,
  ): () => void;
};
type ServiceInput = {
  name: string;
  port: string;
  context: string;
  replicas: string;
};

export function Journey({
  enabled,
  api,
}: {
  enabled: boolean;
  api: JourneyApi;
}) {
  const [groups, setGroups] = useState<Array<{ ref: string; team: string }>>(
    [],
  );
  const [error, setError] = useState('');
  const [step, setStep] = useState(0);
  const stepFocus = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    stepFocus.current?.focus();
  }, [step]);
  const [appName, setAppName] = useState('');
  const [group, setGroup] = useState('');
  const [size, setSize] = useState<'S' | 'M' | 'L'>('S');
  const [services, setServices] = useState<ServiceInput[]>([
    { name: '', port: '8080', context: '.', replicas: '' },
  ]);
  const [database, setDatabase] = useState(false);
  const [messaging, setMessaging] = useState(false);
  const [subjects, setSubjects] = useState('');
  const [foldersConfirmed, setFoldersConfirmed] = useState(false);
  const [removeIndex, setRemoveIndex] = useState<number>();
  const [preview, setPreview] = useState<JourneyPreview>();
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const attempted = useRef(false);
  const [taskId, setTaskId] = useState('');
  const [taskState, setTaskState] = useState<{
    status: string;
    pullRequestUrl?: string;
  }>();
  useEffect(() => {
    if (!taskId || !enabled) return undefined;
    return api.observe(taskId, setTaskState);
  }, [taskId, api, enabled]);
  const submit = async () => {
    if (!preview || attempted.current) return;
    attempted.current = true;
    setTaskState({ status: 'submitting' });
    try {
      const id = await api.submit(preview);
      setTaskState({ status: 'queued' });
      setTaskId(id);
    } catch {
      setTaskState({ status: 'submission-unconfirmed' });
      setError(
        'Submission denied or outcome unknown. Check your tasks before a new sign-in, review and submission. No automatic retry.',
      );
    }
  };
  const invalidate = () => {
    sequence.current += 1;
    setPreview(undefined);
    setFoldersConfirmed(false);
    setBusy(false);
    setError('');
  };
  const requestPreview = async () => {
    const request: JourneyRequest = {
      appName,
      group,
      size,
      services: services.map(s => ({
        name: s.name,
        port: Number(s.port),
        build: { enabled: true, context: s.context },
        ...(s.replicas === '' ? {} : { replicas: Number(s.replicas) }),
      })),
      ...(database
        ? { database: { enabled: true, engine: 'postgresql' as const } }
        : {}),
      ...(messaging
        ? { messaging: { enabled: true, subjects: subjects.split('\n') } }
        : {}),
    };
    if (
      new Set(services.map(s => s.name)).size !== services.length ||
      new Set(services.map(s => s.context)).size !== services.length
    ) {
      setError('Service names and build contexts must be unique.');
      return;
    }
    const current = ++sequence.current;
    setBusy(true);
    setError('');
    try {
      const result = await api.preview(request);
      if (sequence.current === current) {
        setPreview(result);
        setStep(2);
      }
    } catch {
      if (sequence.current === current)
        setError(
          'Preview unavailable or input denied. Sign in if needed and review again.',
        );
    } finally {
      if (sequence.current === current) setBusy(false);
    }
  };
  useEffect(() => {
    sequence.current += 1;
    setPreview(undefined);
    setStep(0);
    setBusy(false);
    setGroup('');
    setGroups([]);
    setFoldersConfirmed(false);
    setError('');
    let active = true;
    if (enabled)
      api
        .options()
        .then(value => {
          if (active) {
            setGroups(value.groups);
            if (!value.groups.length)
              setError('No eligible groups. Contact your operator.');
          }
        })
        .catch(() => {
          if (active)
            setError(
              'Options unavailable. Sign in again and start a new review.',
            );
        });
    return () => {
      active = false;
    };
  }, [enabled, api]);
  if (!enabled) return <p>AppClaim journey is unavailable.</p>;
  const updateService = (
    index: number,
    field: keyof ServiceInput,
    value: string,
  ) => {
    invalidate();
    setServices(current =>
      current.map((service, i) =>
        i === index ? { ...service, [field]: value } : service,
      ),
    );
  };
  return (
    <Paper style={{ padding: 24, maxWidth: 900, margin: '24px auto' }}>
      <Typography variant="h4" component="h1">
        Create an AppClaim
      </Typography>
      <p>
        Names and resources are persistent. Size applies to each service, not to
        the total application. Cost and available capacity are unknown.
      </p>
      {error && <p role="alert">{error}</p>}
      <p aria-live="polite" ref={stepFocus} tabIndex={-1}>
        Step {step + 1}: {['Application', 'Services', 'Review'][step]}
      </p>
      {step === 0 && (
        <form
          onSubmit={event => {
            event.preventDefault();
            setStep(1);
          }}
        >
          <p>
            <label>
              Application name{' '}
              <input
                required
                pattern="[a-z]([a-z0-9\-]{0,30}[a-z0-9])?"
                value={appName}
                onChange={event => setAppName(event.target.value)}
              />
            </label>
          </p>
          <p>
            <label>
              Owner group{' '}
              <select
                required
                value={group}
                onChange={event => setGroup(event.target.value)}
              >
                <option value="">Choose a group</option>
                {groups.map(g => (
                  <option key={g.ref} value={g.ref}>
                    {g.ref}
                  </option>
                ))}
              </select>
            </label>
          </p>
          <p>
            <label>
              Size per service{' '}
              <select
                value={size}
                onChange={event =>
                  setSize(event.target.value as 'S' | 'M' | 'L')
                }
              >
                {['S', 'M', 'L'].map(s => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
          </p>
          <p>
            <label>
              <input
                type="checkbox"
                checked={database}
                onChange={event => setDatabase(event.target.checked)}
              />
              PostgreSQL
            </label>
          </p>
          <p>
            <label>
              <input
                type="checkbox"
                checked={messaging}
                onChange={event => setMessaging(event.target.checked)}
              />
              Messaging
            </label>
          </p>
          {messaging && (
            <p>
              <label>
                Messaging subjects (one per line){' '}
                <textarea
                  required
                  value={subjects}
                  onChange={event => setSubjects(event.target.value)}
                />
              </label>
            </p>
          )}
          <Button
            type="submit"
            variant="contained"
            color="primary"
            disabled={!groups.length}
          >
            Services
          </Button>
        </form>
      )}
      {step === 1 && (
        <form
          onSubmit={event => {
            event.preventDefault();
            if (!busy && foldersConfirmed) void requestPreview();
          }}
        >
          {services.map((service, i) => (
            <fieldset key={i}>
              <legend>Service {i + 1}</legend>
              <p>
                <label>
                  Service {i + 1} name{' '}
                  <input
                    required
                    maxLength={59}
                    pattern="[a-z]([a-z0-9\-]*[a-z0-9])?"
                    value={service.name}
                    onChange={event =>
                      updateService(i, 'name', event.target.value)
                    }
                  />
                </label>
              </p>
              <p>
                <label>
                  Service {i + 1} port{' '}
                  <input
                    required
                    type="number"
                    min="1"
                    max="65535"
                    step="1"
                    value={service.port}
                    onChange={event =>
                      updateService(i, 'port', event.target.value)
                    }
                  />
                </label>
              </p>
              <p>
                <label>
                  Service {i + 1} build context{' '}
                  <input
                    required
                    maxLength={255}
                    pattern="\.|[A-Za-z0-9_][A-Za-z0-9_\-]*(/[A-Za-z0-9_][A-Za-z0-9_\-]*)*"
                    value={service.context}
                    onChange={event =>
                      updateService(i, 'context', event.target.value)
                    }
                  />
                </label>
              </p>
              <p>
                Dockerfile location:{' '}
                <code>
                  {service.context === '.'
                    ? 'Dockerfile'
                    : `${service.context}/Dockerfile`}
                </code>
              </p>
              <p>
                <label>
                  Service {i + 1} replicas override{' '}
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={service.replicas}
                    onChange={event =>
                      updateService(i, 'replicas', event.target.value)
                    }
                  />
                </label>
              </p>
              <Button
                disabled={services.length === 1}
                onClick={() => setRemoveIndex(i)}
              >
                Remove service {i + 1}
              </Button>
            </fieldset>
          ))}
          {removeIndex !== undefined && (
            <div role="alertdialog" aria-label="Confirm service removal">
              <p>
                Remove service {removeIndex + 1} and its selected Dockerfile
                location?
              </p>
              <Button
                onClick={() => {
                  invalidate();
                  setServices(current =>
                    current.filter((_s, i) => i !== removeIndex),
                  );
                  setRemoveIndex(undefined);
                }}
              >
                Confirm removal
              </Button>
              <Button onClick={() => setRemoveIndex(undefined)}>
                Cancel removal
              </Button>
            </div>
          )}
          <Button
            onClick={() => {
              invalidate();
              setServices(current => [
                ...current,
                { name: '', port: '8080', context: '', replicas: '' },
              ]);
            }}
          >
            Add service
          </Button>
          <p>
            <label>
              <input
                required
                type="checkbox"
                checked={foldersConfirmed}
                onChange={event => setFoldersConfirmed(event.target.checked)}
              />
              I confirm these Dockerfile locations.
            </label>
          </p>
          <Button
            onClick={() => {
              invalidate();
              setStep(0);
            }}
          >
            Application
          </Button>
          <Button
            type="submit"
            variant="contained"
            color="primary"
            disabled={busy || !foldersConfirmed}
          >
            Review server values
          </Button>
        </form>
      )}
      {step === 2 && preview && (
        <section>
          <Typography variant="h5" component="h2">
            Server review
          </Typography>
          <p>
            Preview is not a reservation, pull request or deployment. Changes
            require a new review.
          </p>
          <dl>
            <dt>Actor</dt>
            <dd>{preview.review.actor}</dd>
            <dt>Group</dt>
            <dd>{preview.review.group}</dd>
            <dt>Derived team</dt>
            <dd>{preview.review.team}</dd>
          </dl>
          <table>
            <caption>Server-normalized services</caption>
            <thead>
              <tr>
                <th>Service</th>
                <th>Port</th>
                <th>Replicas (source)</th>
                <th>Build/context</th>
                <th>Image</th>
              </tr>
            </thead>
            <tbody>
              {preview.review.normalized.services.map((s, i) => (
                <tr key={i}>
                  <td>{s.name}</td>
                  <td>{s.port}</td>
                  <td>
                    {s.replicas} ({s.replicaSource})
                  </td>
                  <td>
                    {String(s.build.enabled)} / {s.build.context}
                  </td>
                  <td>{s.image ?? 'Build output, not yet observed'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Dependencies and fixed managed intent</h3>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {JSON.stringify(
              {
                database: preview.review.normalized.database ?? null,
                messaging: preview.review.normalized.messaging ?? null,
                managed: preview.review.managed,
                target: preview.review.target,
              },
              null,
              2,
            )}
          </pre>
          <Button
            disabled={attempted.current}
            onClick={() => {
              invalidate();
              setStep(1);
            }}
          >
            Edit services
          </Button>
          <Button
            disabled={attempted.current}
            variant="contained"
            color="primary"
            onClick={() => void submit()}
          >
            Create pull request task
          </Button>
        </section>
      )}
      {taskState && (
        <section aria-live="polite">
          <h2>Task result</h2>
          <p>
            Task {taskId || '(not confirmed)'}: {taskState.status}
          </p>
          {taskState.pullRequestUrl &&
            /^https:\/\/digiorg\.local\/gitea\/DigiOrg\/app-config\/pulls\/[1-9][0-9]{0,15}$/.test(
              taskState.pullRequestUrl,
            ) && (
              <a href={taskState.pullRequestUrl} rel="noopener noreferrer">
                Review pull request
              </a>
            )}
          <p>
            Merge, reconciliation, build, image digest and deployment: unknown.
          </p>
          <p>
            Failed or uncertain writes require manual reconciliation. This page
            never renews an old task proof.
          </p>
        </section>
      )}
    </Paper>
  );
}
