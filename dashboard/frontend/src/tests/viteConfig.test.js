import config from '../../vite.config.js'

describe('Vector Space chunk splitting', () => {
  const groups = config.build.rolldownOptions.output.codeSplitting.groups

  it('defines only three-core and three with three-core taking priority', () => {
    expect(groups.map((group) => group.name)).toEqual([
      'three-core',
      'three',
    ])
    const core = groups.find((group) => group.name === 'three-core')
    const three = groups.find((group) => group.name === 'three')
    expect(core.priority).toBeGreaterThan(three.priority)
  })

  it.each(['/', '\\'])('matches library paths using %s separators', (separator) => {
    const core = groups.find((group) => group.name === 'three-core')
    const three = groups.find((group) => group.name === 'three')
    const corePath = ['node_modules', 'three', 'build', 'three.core.min.js'].join(separator)
    const modulePath = ['node_modules', 'three', 'build', 'three.module.js'].join(separator)

    expect(core.test.test(corePath)).toBe(true)
    expect(core.test.test(corePath.replace('three.core.min.js', 'three.core.js'))).toBe(true)
    expect(three.test.test(modulePath)).toBe(true)
    expect(core.test.test(modulePath)).toBe(false)
  })

  it.each(['/', '\\'])('excludes other library paths using %s separators', (separator) => {
    const excludedPaths = [
      ['node_modules', '@react-three', 'drei', 'index.js'],
      ['node_modules', '@react-three', 'fiber', 'index.js'],
      ['node_modules', 'react', 'index.js'],
      ['node_modules', 'react-dom', 'index.js'],
      ['node_modules', 'socket.io-client', 'index.js'],
    ]
    for (const group of groups) {
      for (const path of excludedPaths) {
        expect(group.test.test(path.join(separator))).toBe(false)
      }
    }
  })

  it('leaves recursive dependency inclusion unspecified in each group', () => {
    for (const group of groups) {
      expect(group).not.toHaveProperty('includeDependenciesRecursively')
    }
  })

  it('keeps the default chunk size warning limit', () => {
    expect(config.build.chunkSizeWarningLimit).toBeUndefined()
  })
})
