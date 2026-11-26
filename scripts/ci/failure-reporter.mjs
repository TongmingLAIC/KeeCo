import { inspect } from 'node:util';

function report(location, errors) {
  if (!errors.length) return;
  console.error(
    `\n[ci-test-failure] ${location}\n${errors
      .map((error) => inspect(error, { depth: 6, colors: false, maxStringLength: 16000 }))
      .join('\n')}`
  );
}

// The standard JSON receipt is written at run end. Print failures immediately
// so a long shard (or a cancelled superseded run) still exposes its cause.
export default class FailureReporter {
  onTestCaseResult(test) {
    const result = test.result();
    if (result.state === 'failed')
      report(`${test.module.moduleId} > ${test.fullName}`, result.errors);
  }

  onTestModuleEnd(module) {
    report(module.moduleId, module.errors());
    for (const suite of module.children.allSuites())
      report(`${module.moduleId} > ${suite.fullName}`, suite.errors());
  }
}
