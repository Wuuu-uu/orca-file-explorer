// 测试共享断言工具：模拟 Orca 宿主层 Zod 严格 JsonValue 校验，防止对象中出现 undefined 属性键。
import { assert } from 'orca/testing'

/**
 * 递归断言任意值严格符合 Orca 宿主 Zod JsonValue 规范：
 * - 允许 null、string、boolean、有限 number、数组与普通对象；
 * - 遇到任何值为 undefined 的对象属性键（或数组元素）立即 fail。
 */
export function assertStrictJsonValue(value: unknown, pathLabel = '$'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return
  }
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${pathLabel} 必须为有限数值，实际为 ${String(value)}`)
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assert.notEqual(value[i], undefined, `${pathLabel}[${i}] 不能为 undefined`)
      assertStrictJsonValue(value[i], `${pathLabel}[${i}]`)
    }
    return
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    assert.ok(proto === Object.prototype || proto === null, `${pathLabel} 必须为普通 JSON 对象`)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const child = (value as Record<string, unknown>)[key]
      assert.notEqual(
        child,
        undefined,
        `${pathLabel}.${key} 的值不能为 undefined（Orca Zod JsonValue 会直接拒绝）`
      )
      assertStrictJsonValue(child, `${pathLabel}.${key}`)
    }
    return
  }
  assert.fail(`${pathLabel} 不是合法 JSON 值（实际类型：${typeof value}）`)
}
