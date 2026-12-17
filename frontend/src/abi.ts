import type { Abi } from 'viem';
import veilbatch from './abi/veilbatch.json';
import erc20 from './abi/erc20.json';
import wrapper from './abi/wrapper.json';
import oracle from './abi/oracle.json';

export const veilbatchAbi = veilbatch as unknown as Abi;
export const erc20Abi = erc20 as unknown as Abi;
export const wrapperAbi = wrapper as unknown as Abi;
export const oracleAbi = oracle as unknown as Abi;
