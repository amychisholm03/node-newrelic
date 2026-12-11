/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const api = require('@opentelemetry/api')
const {
  isApplicationLoggingEnabled,
  isLogForwardingEnabled,
  isMetricsEnabled,
  incrementLoggingLinesMetrics
} = require('#agentlib/util/application-logging.js')

const defaultLogger = require('../../logger').child({ component: 'opentelemetry-metrics' })
const SetupSignal = require('../setup-signal.js')
const NrLoggerProvider = require('./nr-logger-provider.js')
const normalizeTimestamp = require('../utils/normalize-timestamp.js')
const severityToString = require('./severity-to-string.js')

// PROTOTYPE: New Relic reads GenAI message content from span attributes (see
// the `gen_ai.untruncated_attributes` connect response field), but
// `@opentelemetry/instrumentation-openai` <= 0.24.1 only emits content as
// `gen_ai.client.inference.operation.details` log events. Copy that content
// onto the span the event was emitted against, while it is still recording.
const GEN_AI_CONTENT_EVENT = 'gen_ai.client.inference.operation.details'
const GEN_AI_CONTENT_ATTRS = [
  'gen_ai.input.messages',
  'gen_ai.output.messages',
  'gen_ai.system_instructions',
  'gen_ai.tool.definitions'
]

function copyGenAiContentToSpan(agent, record) {
  if (record?.eventName !== GEN_AI_CONTENT_EVENT || !record.context || !record.attributes) {
    return
  }
  if (agent.config.ai_monitoring?.record_content?.enabled === false) {
    return
  }

  const span = api.trace.getSpan(record.context)
  if (!span || typeof span.isRecording !== 'function' || span.isRecording() === false) {
    return
  }

  for (const key of GEN_AI_CONTENT_ATTRS) {
    const value = record.attributes[key]
    if (value === undefined || value === null) {
      continue
    }
    span.setAttribute(key, typeof value === 'string' ? value : JSON.stringify(value))
  }
}

class SetupLogs extends SetupSignal {
  constructor({ agent, logger = defaultLogger } = {}) {
    super({ agent, logger })

    if (isApplicationLoggingEnabled(agent.config) === false) {
      logger.info('application logging disabled, skipping otel logs setup')
      agent.metrics
        .getOrCreateMetric('Supportability/Logging/Nodejs/OpenTelemetryBridge/disabled')
        .incrementCallCount()
      return
    }

    agent.metrics
      .getOrCreateMetric('Supportability/Logging/Nodejs/OpenTelemetryBridge/enabled')
      .incrementCallCount()

    const provider = new NrLoggerProvider(nrEmitHandler, nrEnabledHandler)

    api.logs.setGlobalLoggerProvider(provider)

    function nrEnabledHandler() {
      return isMetricsEnabled(agent.config) === true || isLogForwardingEnabled(agent.config, agent) === true
    }

    function nrEmitHandler(record, scope) {
      const level = severityToString(record.severityNumber ?? 0)
      if (isMetricsEnabled(agent.config) === true) {
        incrementLoggingLinesMetrics(level, agent.metrics)
      }

      copyGenAiContentToSpan(agent, record)

      // TODO: if we decide to support local decorating, implement it here

      if (isLogForwardingEnabled(agent.config, agent) === true) {
        const meta = agent.getLinkingMetadata(true)
        // Prefer the span the log record was explicitly emitted against
        // (`record.context`) over the ambient NR context. OTel instrumentations
        // like `@opentelemetry/instrumentation-openai` emit events against a
        // span that is never made active, so the ambient context points at an
        // unrelated segment (e.g. framework middleware or an HTTP child).
        const spanContext = record.context && api.trace.getSpanContext(record.context)
        if (spanContext && api.trace.isSpanContextValid(spanContext)) {
          meta['trace.id'] = spanContext.traceId
          meta['span.id'] = spanContext.spanId
        }
        const timestamp = normalizeTimestamp(record.timestamp)
        const logData = {
          message: record.body,
          level,
          timestamp,
          ...record.attributes,
          ...meta
        }

        // done after constructing log data because `event.name` could exist in attributes
        // `eventName` from the log record takes precedence
        if (record?.eventName) {
          logData['event.name'] = record.eventName
        }

        // We always attach the instrumentation scope data as log attributes
        // if the OTel Logger has them set.
        // See https://opentelemetry.io/docs/specs/otel/common/mapping-to-non-otlp/#instrumentationscope
        if (typeof scope?.name === 'string') {
          logData['otel.scope.name'] = scope.name
          logData['otel.library.name'] = scope.name
        }
        if (typeof scope?.version === 'string') {
          logData['otel.scope.version'] = scope.version
          logData['otel.library.version'] = scope.version
        }

        agent.logs.add(logData)
      }
    }

    agent.emit('otelLogsBootstrapped')
  }

  teardown() {
    api.logs.disable()
  }
}

module.exports = SetupLogs
