const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const parser = require('@babel/parser');
const {createHash} = require('node:crypto');
const {runJest} = require('./jest-evidence');
const {childEnvironment} = require('./angularjs/adapter');
const {jestResults} = require('./reporting/javascript');
const {MARKER} = require('./persist-tests');
const {measureFiles} = require('./complexity');
const dir = '.aq-generated';
const manifestPath = path.join(dir,'javascript.json');
const MAX_SPEC_BYTES = 20000;
const MAX_SCOPED_FILES = 20;
const MAX_SOURCE_CANDIDATES = 1000;

function resolveLocalImport(importer, specifier, knownFiles) {
  if (typeof specifier !== 'string' || !specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(importer),specifier));
  for (const candidate of [base,base+'.js',base+'/index.js']) if (knownFiles.has(candidate)) return candidate;
  return null;
}

function importedFiles(code, importer, knownFiles) {
  const ast = parser.parse(code,{sourceType:'unambiguous',plugins:['jsx']});
  const dependencies = new Set();
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    let source = null;
    if (['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration'].includes(node.type)) source=node.source;
    else if (node.type === 'ImportExpression') source=node.source;
    else if (node.type === 'CallExpression' && node.callee?.type === 'Import') source=node.arguments?.[0];
    else if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require') source=node.arguments?.[0];
    if (source?.type === 'StringLiteral') {
      const resolved=resolveLocalImport(importer,source.value,knownFiles);
      if (resolved) dependencies.add(resolved);
    }
    for (const [key,value] of Object.entries(node)) {
      if (['loc','start','end','tokens','comments'].includes(key)) continue;
      if (value && typeof value === 'object') {
        if (Array.isArray(value)) value.forEach(visit);
        else if (typeof value.type === 'string') visit(value);
      }
    }
  }
  visit(ast.program);
  return dependencies;
}

async function findRelatedFiles(api,repository,head,changedFiles) {
  if (!changedFiles.length) return [];
  const response=await api(`/repos/${repository}/git/trees/${head}?recursive=1`);
  if (!Array.isArray(response.tree) || response.truncated) throw new Error('Could not scan the complete source tree for related files.');
  const candidates=response.tree.filter(item=>item.type==='blob' && /^src\/.*\.js$/.test(item.path) && !/\.(test|spec)\.js$/.test(item.path) && !changedFiles.includes(item.path)).map(item=>item.path).sort();
  if (candidates.length > MAX_SOURCE_CANDIDATES) throw new Error('Too many source files to scan for related imports.');
  const changedSet=new Set(changedFiles);
  const knownFiles=new Set([...changedFiles,...candidates]);
  const related=[];
  for (const filename of candidates) {
    const encoded=filename.split('/').map(encodeURIComponent).join('/');
    const blob=await api(`/repos/${repository}/contents/${encoded}?ref=${head}`);
    if (blob.encoding!=='base64' || typeof blob.content!=='string') throw new Error('Could not read a source file while scanning related imports.');
    const code=Buffer.from(blob.content,'base64').toString('utf8');
    try {
      if ([...importedFiles(code,filename,knownFiles)].some(file=>changedSet.has(file))) related.push(filename);
    } catch {
      // A file with unsupported or invalid syntax cannot be safely classified as a dependency.
    }
  }
  if (changedFiles.length + related.length > MAX_SCOPED_FILES) throw new Error('Changed and related source files exceed the 20-file limit; split the PR.');
  return related;
}

async function readSpecContext(api,repository,head,sourcePath) {
  const sourceSpecPath='docs/specs/'+sourcePath.replace(/\.js$/,'.md');
  const sections=[];
  async function readOptional(specPath,label) {
    const encodedPath=specPath.split('/').map(encodeURIComponent).join('/');
    try {
      const blob=await api('/repos/'+repository+'/contents/'+encodedPath+'?ref='+head);
      if (typeof blob.content!=='string' || blob.encoding!=='base64') return false;
      const content=Buffer.from(blob.content,'base64').toString('utf8');
      if (Buffer.byteLength(content)>MAX_SPEC_BYTES) {
        console.warn('Ignoring oversized specification '+specPath+' (limit '+MAX_SPEC_BYTES+' bytes).');
        return true;
      }
      sections.push('--- '+label+': '+specPath+' (applies to '+sourcePath+') ---\n'+content);
      return true;
    } catch (error) {
      if (error.status!==404) console.warn('Could not read optional specification '+specPath+'.');
      return false;
    }
  }
  await readOptional(sourceSpecPath,'File specification');
  await readOptional('docs/specs/project.md','Project specification');
  return sections.join('\n\n');
}

function fixSourceImportPaths(testCode, testPath, sourcePath) {
  const ast = parser.parse(testCode,{sourceType:'unambiguous',plugins:['jsx']});
  const expected = path.posix.relative(path.posix.dirname(testPath),sourcePath).replace(/\.js$/,'');
  const sourceBase = path.posix.basename(sourcePath,'.js');
  const edits = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    let specifier = null;
    if (['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration'].includes(node.type)) specifier=node.source;
    else if (node.type === 'CallExpression' && (node.callee?.type === 'Import' || node.callee?.type === 'Identifier' && node.callee.name === 'require')) specifier=node.arguments?.[0];
    else if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && node.callee.object?.type === 'Identifier' && node.callee.object.name === 'jest' && ['mock','doMock','unmock','requireActual','requireMock'].includes(node.callee.property?.name)) specifier=node.arguments?.[0];
    else if (node.type === 'ImportExpression') specifier=node.source;
    if (specifier?.type === 'StringLiteral' && specifier.value.startsWith('.')) {
      let corrected=specifier.value;
      if (path.posix.basename(corrected.replace(/\.js$/,'')) === sourceBase && corrected !== expected) corrected=expected;
      else if (corrected.startsWith('../src/')) corrected='../../src/'+corrected.slice('../src/'.length);
      else if (corrected.startsWith('./src/')) corrected='../../src/'+corrected.slice('./src/'.length);
      if (corrected !== specifier.value) edits.push({start:specifier.start+1,end:specifier.end-1,value:corrected});
    }
    for (const [key,value] of Object.entries(node)) {
      if (['loc','start','end','tokens','comments'].includes(key)) continue;
      if (value && typeof value === 'object') {
        if (Array.isArray(value)) value.forEach(visit);
        else if (typeof value.type === 'string') visit(value);
      }
    }
  }
  visit(ast.program);
  for (const edit of edits.sort((a,b)=>b.start-a.start)) testCode=testCode.slice(0,edit.start)+edit.value+testCode.slice(edit.end);
  if (edits.length) console.warn(`Corrected ${edits.length} generated test import path(s) for ${sourcePath}.`);
  return testCode;
}

function read(head) {
  if (fs.statSync(manifestPath).size > 2*1024*1024) throw new Error('Oversized generation artifact');
  const data = JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  if (data.version !== 1 || data.head !== head || data.framework !== 'javascript' || !data.files || Object.keys(data.files).length > MAX_SCOPED_FILES) throw new Error('Invalid generation artifact or stale commit');
  for (const [name,text] of Object.entries(data.files)) if (!/^Test\/quality-gate\/[a-f0-9]{16}\.test\.js$/.test(name) || typeof text !== 'string' || !text.startsWith(MARKER) || text.length > 100000) throw new Error('Invalid generated test file');
  if (data.changedFiles && (!Array.isArray(data.changedFiles) || data.changedFiles.some(file=>typeof file!=='string'))) throw new Error('Invalid changed-file list');
  if (data.relatedFiles && (!Array.isArray(data.relatedFiles) || data.relatedFiles.some(file=>typeof file!=='string'))) throw new Error('Invalid related-file list');
  if (data.modifiedFiles && (!Array.isArray(data.modifiedFiles) || data.modifiedFiles.some(file=>typeof file!=='string'))) throw new Error('Invalid analyzed-file list');
  return data;
}

const validThreshold = value => Number.isInteger(value) && value >= 1 && value <= 100;

function coverageTarget(config, file, classification) {
  const importance = classification?.review?.status !== 'unavailable' &&
    ['critical','high','medium','low'].includes(classification?.importance)
    ? classification.importance : 'unavailable';
  const override = config.files?.[file];
  if (validThreshold(override)) return {importance, required:override, source:'Project override'};
  const proposed = classification?.min_coverage_threshold;
  if (importance !== 'unavailable' && validThreshold(proposed)) {
    return {importance, required:proposed, source:'AI recommendation'};
  }
  return {importance, required:config.global, source:'Project default'};
}

async function generate({api,repository,head,files,classify,generateText,template}) {
  const data = {version:1,framework:'javascript',head,status:'unavailable',files:{},classifications:{},changedFiles:[],relatedFiles:[],modifiedFiles:[],aiErrors:[]};
  try {
    const source = files.filter(f=>f.status !== 'removed' && /^src\/.*\.js$/.test(f.filename) && !/\.(test|spec)\.js$/.test(f.filename));
    if (source.length > 20) throw new Error('Too many changed source files; split the PR');
    const configFile = await api(`/repos/${repository}/contents/config_cov.json?ref=${head}`);
    data.config = JSON.parse(Buffer.from(configFile.content,'base64').toString('utf8'));
    if (data.config.files && (typeof data.config.files !== 'object' || Array.isArray(data.config.files) || Object.values(data.config.files).some(n=>!Number.isInteger(n)||n<1||n>100))) throw new Error('Invalid per-file coverage config');
    data.changedFiles=source.map(file=>file.filename);
    if (!source.length) { data.status='existing'; return data; }
    data.relatedFiles=await findRelatedFiles(api,repository,head,data.changedFiles);
    data.modifiedFiles=[...data.changedFiles,...data.relatedFiles];
    for (const filename of data.modifiedFiles) {
      const encoded=filename.split('/').map(encodeURIComponent).join('/');
      const blob = await api(`/repos/${repository}/contents/${encoded}?ref=${head}`);
      const code = Buffer.from(blob.content,'base64').toString('utf8');
      if (Buffer.byteLength(code) > 40000) throw new Error('Source exceeds AI context limit');
      const classification = await classify(filename,code);
      classification.targetCoverage = coverageTarget(data.config,filename,classification).required;
      data.classifications[filename] = classification;
      const name = 'Test/quality-gate/'+createHash('sha256').update(filename).digest('hex').slice(0,16)+'.test.js';
      let relative = path.posix.relative(path.posix.dirname(name),filename);
      if (!relative.startsWith('.')) relative='./'+relative;
      const specContext=await readSpecContext(api,repository,head,filename);
      const prompt = template.replaceAll('{{source_file}}',filename).replaceAll('{{relative_path}}',relative)
        .replaceAll('{{code}}',code).replace('{{classification}}',JSON.stringify(classification))
        .replace('{{spec_context}}',specContext).replace('{{target_coverage}}',String(classification.targetCoverage));
      let text = (await generateText(prompt)).trim().replace(/^```(?:javascript|js)?\s*\n?/,'').replace(/\n?```$/,'');
      text = fixSourceImportPaths(text,name,filename);
      new vm.Script(text); // Parse, never execute with AI credentials.
      if (!/\b(test|it|describe)(?:\.(each|only|skip))?\s*\(/.test(text)) throw new Error('AI output has no Jest tests');
      data.files[name]=MARKER+text+'\n';
    }
    data.status='generated';
  } catch (error) { data.aiErrors.push(error.name === 'AIError' ? error.message : 'JavaScript test generation incomplete; check source, coverage config and AI output.'); }
  finally {
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(manifestPath,JSON.stringify(data,null,2));
  }
  return data;
}

function checks(head,installStatus,audit) {
  const summary = {framework:'javascript',head,changedFiles:[],relatedFiles:[],modifiedFiles:[],classifications:{},testsGenerated:0,
    tests:{status:'unavailable'},jestPassed:false,coverageMet:false,coverage:{},audit:null,aiErrors:[],success:false,startTime:Date.now()};
  try {
    const data = read(head);
    Object.assign(summary,{changedFiles:data.changedFiles || data.modifiedFiles,relatedFiles:data.relatedFiles || [],modifiedFiles:data.modifiedFiles || data.changedFiles || [],classifications:data.classifications,aiErrors:data.aiErrors,testsGenerated:Object.keys(data.files).length});
    summary.install={status:installStatus==='success'?'passed':'failed'};
    summary.testOrigin=data.status==='existing'?'existing':'generated';
    summary.reviewSkipped=data.status==='existing';
    try { summary.audit=audit(); } catch { summary.audit={status:'error',isSecure:false}; }
    if (!['generated','existing'].includes(data.status) || installStatus !== 'success') throw new Error('Tests unavailable or dependency installation failed');
    for (const [name,text] of Object.entries(data.files)) {
      // Refuse symlinked directories/files from untrusted checkouts.
      let current=process.cwd();
      for (const segment of name.split('/')) {
        current=path.join(current,segment);
        if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('Generated test path is a symlink');
      }
      fs.mkdirSync(path.dirname(name),{recursive:true}); fs.writeFileSync(name,text);
    }
    for (const file of ['.aq-jest-results.json','coverage/coverage-summary.json']) if (fs.existsSync(file)) fs.unlinkSync(file);
    const {result,entries} = runJest(childEnvironment());
    console.log(result.stdout || ''); console.log(result.stderr || '');
    const results=JSON.parse(fs.readFileSync('.aq-jest-results.json','utf8'));
    summary.tests=jestResults(results,(result.stdout||'')+'\n'+(result.stderr||''),result.status,entries);
    for (const name of Object.keys(data.files)) {
      if (!results.testResults?.some(suite=>path.resolve(suite.name)===path.resolve(name))) throw new Error('Jest config did not run all generated tests; include Test/quality-gate/ in the project test roots');
    }
    summary.jestPassed=!result.error && result.status===0 && summary.tests.total>0 && summary.tests.passed>0;
    const coverage=JSON.parse(fs.readFileSync('coverage/coverage-summary.json','utf8'));
    summary.coverage={...coverage.total,required:data.config.global};
    if (!Number.isInteger(data.config.global) || data.config.global<1 || data.config.global>100) throw new Error('Invalid coverage configuration');
    summary.coverageMet=Number(coverage.total?.statements?.pct)>=data.config.global;
    summary.fileStatus={};
    for (const file of data.modifiedFiles) {
      const measured=coverage[path.resolve(file)] || {};
      const actual=measured.statements?.pct;
      const target=coverageTarget(data.config,file,data.classifications?.[file]);
      const pass=Number.isFinite(actual) && actual>=target.required;
      summary.fileStatus[file]={actual,metrics:Object.fromEntries(['statements','branches','functions','lines'].map(key=>[key,measured[key]?.pct])),...target,pass};
      if (!pass) summary.coverageMet=false;
    }
    summary.complexity=measureFiles(data.modifiedFiles, file => fs.readFileSync(file,'utf8'), data.config);
    summary.success=summary.jestPassed && summary.coverageMet && summary.complexity.status==='passed' && summary.audit.isSecure===true && !summary.aiErrors.length;
  } catch (error) { summary.aiErrors.push('Checks incomplete: '+error.message); }
  finally { fs.writeFileSync('.gate-state.json',JSON.stringify(summary,null,2)); }
  return summary;
}

function state(head) {
  if (fs.statSync('.gate-state.json').size > 2*1024*1024) throw new Error('Oversized check artifact');
  const data=JSON.parse(fs.readFileSync('.gate-state.json','utf8'));
  if (data.head!==head || data.framework!=='javascript') throw new Error('Check artifact belongs to a different commit');
  return data;
}
module.exports={generate,checks,read,state,fixSourceImportPaths};
