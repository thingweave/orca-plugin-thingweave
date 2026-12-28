import { translate } from './i18n.ts'
import { blank, type Locale } from './protocol.ts'
import {
  buildWorkbenchFromDetail,
  type SystemWorkbenchData,
  type SystemWorkbenchPayload,
  type WorkbenchAgentConnection,
} from './workbench-model.ts'

export function createEnvironmentalSamplerPayload(locale: Locale = 'zh'): SystemWorkbenchPayload {
  const names = [
    translate(locale, 'wb.sampleControl'),
    translate(locale, 'wb.sampleSensor'),
    translate(locale, 'wb.samplePower'),
  ]
  const materials = names.map((name) => name + ', 1').join('\n')
  const { agentConnection: _connection, ...sample } = buildWorkbenchFromDetail(
    {
      id: 'sample-env-sampler',
      seq: null,
      revision: 0,
      impact: [],
      history: [],
      fields: { ...blank, title: translate(locale, 'wb.sampleTitle'), materials },
    },
    null,
    null,
    locale,
  )
  sample.sourceName = sample.csvImport.fileName = translate(locale, 'wb.partsCsv')
  sample.jsonImport.fileName = translate(locale, 'wb.samplerJson')
  for (const part of sample.materials) {
    part.sourceName = sample.sourceName
    part.modelSpec = null
    part.summaryNote = translate(locale, 'wb.modelUnspecified')
  }
  return { ...sample, sample: true }
}

export function createEnvironmentalSamplerSample(
  agentConnection: WorkbenchAgentConnection,
  locale: Locale = 'zh',
): SystemWorkbenchData {
  return { ...createEnvironmentalSamplerPayload(locale), agentConnection }
}
