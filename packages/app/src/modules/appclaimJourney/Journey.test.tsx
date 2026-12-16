import { render, screen, fireEvent, act } from '@testing-library/react';
import { Journey } from './Journey';

describe('connected AppClaim journey', () => {
  it('is unavailable when the frontend flag is off', () => {
    const api: any = { options: jest.fn() };
    render(<Journey enabled={false} api={api} />);
    expect(
      screen.getByText('AppClaim journey is unavailable.'),
    ).toBeInTheDocument();
    expect(api.options).not.toHaveBeenCalled();
  });
  it('uses server-eligible groups and advances to explicit service folders', async () => {
    const api: any = {
      options: async () => ({
        groups: [{ ref: 'group:default/team', team: 'platform-team' }],
      }),
    };
    render(<Journey enabled api={api} />);
    expect(
      await screen.findByRole('option', { name: 'group:default/team' }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Application name'), {
      target: { value: 'sample-app' },
    });
    fireEvent.change(screen.getByLabelText('Owner group'), {
      target: { value: 'group:default/team' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Services' }));
    expect(screen.getByLabelText('Service 1 name')).toBeInTheDocument();
    expect(screen.getByText('Step 2: Services')).toHaveFocus();
    expect(screen.getByLabelText('Service 1 build context')).toHaveValue('.');
    expect(screen.getByText('Dockerfile')).toBeInTheDocument();
  });
  it('previews typed services with blank omitted and explicit one, using server replica values', async () => {
    const preview = jest.fn(async (request: any) => ({
      expectedPreviewDigest: `sha256:${'a'.repeat(64)}`,
      review: {
        version: 1,
        actor: 'user:default/alice',
        group: request.group,
        team: 'platform-team',
        request,
        normalized: {
          ...request,
          services: request.services.map((s: any) => ({
            ...s,
            replicas: 7,
            replicaSource: 'size',
          })),
        },
        managed: { cluster: 'digiorg-core-dev' },
        target: {
          server: 'https://digiorg.local/gitea',
          owner: 'DigiOrg',
          repository: 'app-config',
          base: 'main',
          branch: 'appclaim/create/sample-app',
          path: 'claims/sample-app.yaml',
        },
      },
    }));
    const api: any = {
      options: async () => ({
        groups: [{ ref: 'group:default/team', team: 'platform-team' }],
      }),
      preview,
    };
    render(<Journey enabled api={api} />);
    await screen.findByRole('option', { name: 'group:default/team' });
    fireEvent.change(screen.getByLabelText('Application name'), {
      target: { value: 'sample-app' },
    });
    fireEvent.change(screen.getByLabelText('Owner group'), {
      target: { value: 'group:default/team' },
    });
    fireEvent.click(screen.getByLabelText('PostgreSQL'));
    fireEvent.click(screen.getByLabelText('Messaging'));
    fireEvent.change(
      screen.getByLabelText('Messaging subjects (one per line)'),
      { target: { value: 'events.created' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Services' }));
    fireEvent.change(screen.getByLabelText('Service 1 name'), {
      target: { value: 'web' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add service' }));
    fireEvent.change(screen.getByLabelText('Service 2 name'), {
      target: { value: 'worker' },
    });
    fireEvent.change(screen.getByLabelText('Service 2 build context'), {
      target: { value: 'worker' },
    });
    fireEvent.change(screen.getByLabelText('Service 2 replicas override'), {
      target: { value: '1' },
    });
    fireEvent.click(
      screen.getByLabelText('I confirm these Dockerfile locations.'),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Review server values' }),
    );
    expect(
      await screen.findByRole('heading', { name: 'Server review' }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('7 (size)')).toHaveLength(2);
    const request = preview.mock.calls[0][0];
    expect(request.services[0]).not.toHaveProperty('replicas');
    expect(request.services[1].replicas).toBe(1);
    expect(request.database).toEqual({ enabled: true, engine: 'postgresql' });
    expect(request.messaging).toEqual({
      enabled: true,
      subjects: ['events.created'],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit services' }));
    expect(
      screen.queryByRole('heading', { name: 'Server review' }),
    ).not.toBeInTheDocument();
  });
  it('submits one reviewed task and distinguishes a PR receipt from deployment', async () => {
    let update: any;
    const submit = jest.fn(async () => 'task-1');
    const api: any = {
      options: async () => ({
        groups: [{ ref: 'group:default/team', team: 'platform-team' }],
      }),
      preview: async (request: any) => ({
        expectedPreviewDigest: `sha256:${'a'.repeat(64)}`,
        review: {
          actor: 'user:default/alice',
          group: request.group,
          team: 'platform-team',
          request,
          normalized: {
            services: [
              { ...request.services[0], replicas: 2, replicaSource: 'size' },
            ],
          },
          target: {},
          managed: {},
        },
      }),
      submit,
      observe: (_id: string, listener: any) => {
        update = listener;
        return () => {};
      },
    };
    render(<Journey enabled api={api} />);
    await screen.findByRole('option', { name: 'group:default/team' });
    fireEvent.change(screen.getByLabelText('Application name'), {
      target: { value: 'sample-app' },
    });
    fireEvent.change(screen.getByLabelText('Owner group'), {
      target: { value: 'group:default/team' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Services' }));
    fireEvent.change(screen.getByLabelText('Service 1 name'), {
      target: { value: 'web' },
    });
    fireEvent.click(
      screen.getByLabelText('I confirm these Dockerfile locations.'),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Review server values' }),
    );
    await screen.findByRole('heading', { name: 'Server review' });
    const button = screen.getByRole('button', {
      name: 'Create pull request task',
    });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText('Task task-1: queued')).toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(1);
    act(() =>
      update({
        status: 'pr-created',
        pullRequestUrl:
          'https://digiorg.local/gitea/DigiOrg/app-config/pulls/1',
      }),
    );
    expect(
      screen.getByRole('link', { name: 'Review pull request' }),
    ).toHaveAttribute(
      'href',
      'https://digiorg.local/gitea/DigiOrg/app-config/pulls/1',
    );
    expect(
      screen.getByText(
        'Merge, reconciliation, build, image digest and deployment: unknown.',
      ),
    ).toBeInTheDocument();
  });
  it('discards an in-flight preview after the feature flag changes', async () => {
    let resolvePreview: (value: any) => void = () => {};
    const api: any = {
      options: async () => ({
        groups: [{ ref: 'group:default/team', team: 'platform-team' }],
      }),
      preview: () =>
        new Promise(resolve => {
          resolvePreview = resolve;
        }),
    };
    const view = render(<Journey enabled api={api} />);
    await screen.findByRole('option', { name: 'group:default/team' });
    fireEvent.change(screen.getByLabelText('Application name'), {
      target: { value: 'sample-app' },
    });
    fireEvent.change(screen.getByLabelText('Owner group'), {
      target: { value: 'group:default/team' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Services' }));
    fireEvent.change(screen.getByLabelText('Service 1 name'), {
      target: { value: 'web' },
    });
    fireEvent.click(
      screen.getByLabelText('I confirm these Dockerfile locations.'),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Review server values' }),
    );
    view.rerender(<Journey enabled={false} api={api} />);
    await act(async () =>
      resolvePreview({
        expectedPreviewDigest: `sha256:${'a'.repeat(64)}`,
        review: {
          actor: 'user:default/alice',
          group: 'group:default/team',
          team: 'platform-team',
          normalized: { services: [] },
        },
      }),
    );
    view.rerender(<Journey enabled api={api} />);
    expect(
      screen.queryByRole('heading', { name: 'Server review' }),
    ).not.toBeInTheDocument();
  });
  it('rejects unsafe service names and contexts with native constraint validation', async () => {
    const api: any = {
      options: async () => ({
        groups: [{ ref: 'group:default/team', team: 'platform-team' }],
      }),
    };
    render(<Journey enabled api={api} />);
    await screen.findByRole('option', { name: 'group:default/team' });
    fireEvent.change(screen.getByLabelText('Application name'), {
      target: { value: 'sample-app' },
    });
    fireEvent.change(screen.getByLabelText('Owner group'), {
      target: { value: 'group:default/team' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Services' }));
    const name = screen.getByLabelText('Service 1 name') as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'Bad_Name' } });
    expect(name.checkValidity()).toBe(false);
    fireEvent.change(name, { target: { value: 'web' } });
    expect(name.checkValidity()).toBe(true);
    const context = screen.getByLabelText(
      'Service 1 build context',
    ) as HTMLInputElement;
    fireEvent.change(context, { target: { value: '../web' } });
    expect(context.checkValidity()).toBe(false);
    fireEvent.change(context, { target: { value: 'services/web' } });
    expect(context.checkValidity()).toBe(true);
  });
  it('requires explicit removal confirmation and keeps at least one service', async () => {
    const api: any = {
      options: async () => ({
        groups: [{ ref: 'group:default/team', team: 'platform-team' }],
      }),
    };
    render(<Journey enabled api={api} />);
    await screen.findByRole('option', { name: 'group:default/team' });
    fireEvent.change(screen.getByLabelText('Application name'), {
      target: { value: 'sample-app' },
    });
    fireEvent.change(screen.getByLabelText('Owner group'), {
      target: { value: 'group:default/team' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Services' }));
    expect(
      screen.getByRole('button', { name: 'Remove service 1' }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add service' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove service 2' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Service 2 name')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }));
    expect(screen.queryByLabelText('Service 2 name')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Remove service 1' }),
    ).toBeDisabled();
  });
});
