/**
 * Builds the serialisable tree rendered by the panel's "Function structure"
 * section.
 *
 * The tree is generated recursively from the declarator type nodes produced by
 * `ctype.js`; nothing is hard-coded for a particular declaration. Pointers and
 * arrays that merely wrap a function type are folded into the node label
 * (`指向函数的指针 int (*)(int,int)`) and their inner parameters become child
 * rows, matching the usual right-left reading of a C declarator.
 */

import { countFunctionTypes, functionParamsOf, spellType, typeShape } from './ctype.js';

const MAX_DEPTH = 12;
const MAX_NODES = 240;

/**
 * @typedef {Object} HierarchyNode
 * @property {string} key
 * @property {'root'|'return'|'params'|'param'} kind
 * @property {string} [name]
 * @property {number} [index]
 * @property {'name'|'index'} [labelMode]
 * @property {string} [typeText]
 * @property {'function'|'fn-pointer'|'fn-array'|'type'} [shape]
 * @property {HierarchyNode[]} [children]
 */

/**
 * @param {import('./signature.js').FunctionModel} model
 * @returns {{available:boolean, reason?:string, nestedCount:number, root?:HierarchyNode}}
 */
export function buildHierarchy(model) {
  if (!model || model.style !== 'cpp' || !model.structured) {
    return { available: false, reason: 'no-structure', nestedCount: 0 };
  }

  const paramTypes = model.params.map((param) => param.typeNode || null);
  const nestedCount =
    countFunctionTypes(model.structured.returns) +
    paramTypes.reduce((total, type) => total + countFunctionTypes(type), 0);

  if (nestedCount === 0) {
    return { available: false, reason: 'flat', nestedCount: 0 };
  }

  let nodeCount = 0;
  const budget = () => {
    nodeCount += 1;
    return nodeCount <= MAX_NODES;
  };

  /**
   * @param {string} key
   * @param {any} type
   * @param {number} depth
   * @returns {HierarchyNode[]}
   */
  const typeChildren = (key, type, depth) => {
    if (!type || depth >= MAX_DEPTH) return [];
    const params = functionParamsOf(type);
    if (!params || params.length === 0) return [];
    /** @type {HierarchyNode[]} */
    const children = [];
    for (let index = 0; index < params.length; index += 1) {
      if (!budget()) break;
      const param = params[index];
      children.push({
        key: `${key}/${index}`,
        kind: 'param',
        index,
        name: '',
        labelMode: 'index',
        typeText: spellType(param.typeNode || null),
        shape: typeShape(param.typeNode),
        children: typeChildren(`${key}/${index}`, param.typeNode, depth + 1),
      });
    }
    return children;
  };

  const returnType = model.structured.returns;
  const returnRow = {
    key: 'root/return',
    kind: 'return',
    typeText: spellType(returnType),
    shape: typeShape(returnType),
    children: typeChildren('root/return', returnType, 0),
  };

  /** @type {HierarchyNode[]} */
  const paramRows = [];
  for (let index = 0; index < model.params.length; index += 1) {
    if (!budget()) break;
    const param = model.params[index];
    const type = paramTypes[index];
    paramRows.push({
      key: `root/params/${index}`,
      kind: 'param',
      index,
      name: param.name || '',
      labelMode: param.name ? 'name' : 'index',
      typeText: spellType(type),
      shape: typeShape(type),
      children: typeChildren(`root/params/${index}`, type, 0),
    });
  }

  return {
    available: true,
    nestedCount,
    root: {
      key: 'root',
      kind: 'root',
      name: model.name,
      children: [returnRow, { key: 'root/params', kind: 'params', children: paramRows }],
    },
  };
}
