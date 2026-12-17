import type { Entity } from '@backstage/catalog-model';

// Compiled into the backend bundle; the catalog provider registers this exact
// owned template. No mutable URL, filesystem location or second publisher.
export const journeyTemplate: Entity = {
  apiVersion: 'scaffolder.backstage.io/v1beta3',
  kind: 'Template',
  metadata: {
    name: 'appclaim-journey',
    annotations: {
      'backstage.io/managed-by-location': 'appclaim-journey:template',
      'backstage.io/managed-by-origin-location': 'appclaim-journey:template',
    },
    namespace: 'default',
    title: 'Reviewed AppClaim',
    description: 'Server-reviewed AppClaim creation; no deployment guarantee.',
  },
  spec: {
    owner: 'group:default/platform-team',
    type: 'service',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [
        'appName',
        'group',
        'size',
        'services',
        'expectedPreviewDigest',
      ],
      properties: {
        appName: { type: 'string' },
        group: { type: 'string' },
        size: { type: 'string', enum: ['S', 'M', 'L'] },
        services: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['name', 'port', 'build'],
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
              image: { type: 'string' },
              replicas: { type: 'integer', minimum: 1 },
              build: {
                type: 'object',
                additionalProperties: false,
                required: ['enabled'],
                properties: {
                  enabled: { type: 'boolean' },
                  context: { type: 'string' },
                },
              },
            },
          },
        },
        database: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            engine: { type: 'string', enum: ['postgresql'] },
          },
        },
        messaging: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            subjects: { type: 'array', items: { type: 'string' } },
          },
        },
        expectedPreviewDigest: {
          type: 'string',
          pattern: '^sha256:[a-f0-9]{64}$',
        },
      },
    },
    secrets: {
      schema: {
        type: 'object',
        required: ['publisherIdentityToken'],
        properties: {
          publisherIdentityToken: { type: 'string', minLength: 1 },
        },
      },
    },
    steps: [
      {
        id: 'publish',
        name: 'Validate and prepare AppClaim pull request',
        action: 'appclaim:publish',
        input: {
          appName: '${{ parameters.appName }}',
          group: '${{ parameters.group }}',
          size: '${{ parameters.size }}',
          services: '${{ parameters.services }}',
          database: '${{ parameters.database }}',
          messaging: '${{ parameters.messaging }}',
          expectedPreviewDigest: '${{ parameters.expectedPreviewDigest }}',
        },
      },
    ],
    output: {
      publisher: '${{ steps.publish.output.result }}',
      links: [
        {
          title: 'Review AppClaim pull request',
          url: '${{ steps.publish.output.result.pullRequestUrl }}',
        },
      ],
    },
  },
};
