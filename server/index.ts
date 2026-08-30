import { schema, type TypeOf } from '@kbn/config-schema';
import type { PluginConfigDescriptor, PluginInitializerContext } from '@kbn/core/server';

const configSchema = schema.object({
  enabled: schema.boolean({ defaultValue: true }),
  /**
   * Both live under ".kibana-", where Kibana's own system user may read and
   * write (like Kibana's event log), so no extra credentials are needed.
   */
  profileIndex: schema.string({ defaultValue: '.kibana-tocharian-ai-profiles' }),
  auditDataStream: schema.string({ defaultValue: '.kibana-tocharian-ai-audit' }),
  /**
   * Only needed when profileIndex / auditDataStream are changed to names
   * outside ".kibana-*": base64 "id:api_key" of an Elasticsearch API key that
   * may write them (Kibana keystore). Otherwise Kibana's own identity is used.
   */
  serviceApiKey: schema.maybe(schema.string()),
  /** Optional preconfigured model API key (Kibana keystore). Overrides the UI value. */
  modelApiKey: schema.maybe(schema.string()),
});

export type TocharianAiConfig = TypeOf<typeof configSchema>;

export const config: PluginConfigDescriptor<TocharianAiConfig> = {
  schema: configSchema,
};

export async function plugin(initializerContext: PluginInitializerContext<TocharianAiConfig>) {
  const { TocharianAiPlugin } = await import('./plugin');
  return new TocharianAiPlugin(initializerContext);
}
