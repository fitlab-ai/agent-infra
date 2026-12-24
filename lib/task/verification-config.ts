import fs from 'node:fs';
import path from 'node:path';

import { getArtifactSchema } from './artifact-schema.ts';

type VerificationCheckConfig = Record<string, unknown> & {
  required_fields?: string[];
  expected_step?: string;
  expected_status?: string;
  match_task_dir?: boolean;
  file_pattern?: string;
  required_sections?: string[];
  required_patterns?: string[];
  state_check_patterns?: string[];
  stage?: string;
  require_all_checked?: boolean;
  stage_scope?: unknown;
};

type VerificationConfig = {
  skill?: string;
  checks: Record<string, VerificationCheckConfig | null>;
};

/**
 * Loads a skill's verify.json assuming its author follows VerificationCheckConfig.
 * Runtime checks cover the checks container and artifact schema constraints only.
 * Individual check fields are consumed as supplied.
 */
function loadVerificationConfig(repositoryRoot: string, skillName: string): VerificationConfig {
  const verifyPath = path.join(repositoryRoot, '.agents', 'skills', skillName, 'config', 'verify.json');
  if (!fs.existsSync(verifyPath)) throw new Error(`config/verify.json not found for skill '${skillName}'`);
  const parsed = JSON.parse(fs.readFileSync(verifyPath, 'utf8')) as Partial<VerificationConfig>;
  if (!parsed.checks || typeof parsed.checks !== 'object' || Array.isArray(parsed.checks)) {
    throw new Error(`config/verify.json has invalid checks for skill '${skillName}'`);
  }
  const artifact = parsed.checks.artifact;
  if (artifact && typeof artifact === 'object' && !Array.isArray(artifact)) {
    const schema = artifact.schema;
    if (schema !== undefined && (typeof schema !== 'string' || !getArtifactSchema(schema))) {
      const schemaValue = schema as string;
      throw new Error(`config/verify.json has unknown artifact schema '${String(schemaValue)}' for skill '${skillName}'`);
    }
    if (schema !== undefined && 'required_patterns' in artifact) {
      throw new Error(`config/verify.json must not duplicate required_patterns for schema '${String(schema)}' in skill '${skillName}'`);
    }
  }
  return { ...(parsed.skill ? { skill: parsed.skill } : {}), checks: parsed.checks };
}

export { loadVerificationConfig };
export type { VerificationCheckConfig, VerificationConfig };
