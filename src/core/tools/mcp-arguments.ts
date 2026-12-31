import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation';
import type { JsonObject } from '../../shared/contracts.js';
import { validationError } from '../errors.js';

const validators = new WeakMap<JsonObject, JsonSchemaValidator<JsonObject>>();

export function parseMcpArguments(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('外部工具参数必须为 JSON 对象');
  }
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 262_144) throw validationError('外部工具参数超出大小限制');
  return JSON.parse(json) as JsonObject;
}

export function validateMcpArguments(schema: JsonObject, value: JsonObject): void {
  let validator = validators.get(schema);
  if (!validator) {
    try {
      // 单个服务端定义的 $id 不应复用另一台服务的校验器。
      validator = new AjvJsonSchemaValidator().getValidator<JsonObject>(schema as JsonSchemaType);
      validators.set(schema, validator);
    } catch {
      throw validationError('外部服务器的工具参数定义无效');
    }
  }
  if (!validator(value).valid) throw validationError('参数不符合外部工具定义');
}
