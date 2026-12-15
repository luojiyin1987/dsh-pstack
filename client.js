/**
 * Browser half: a configuration card inside the Plugins settings page.
 *
 * Registered twice, matching how the Plugins page resolves configuration: per
 * row (`plugins.row.config`, keyed `<package>#<row id>`) and per bundle
 * (`plugins.bundle.config`, keyed by package name). Both render this component.
 *
 * Data comes from the Host half over `/dsh-pstack/config`, an `auth: 'required'`
 * route, so the browser's existing session authorizes it.
 *
 * Layout: aligned twelve-column sections, with stacked controls in narrow
 * plugin panes. Local CLI paths use a disclosure. Desktop column map:
 *
 *   role row   label 1-3   provider 4-6   model 7-10   effort 11-12
 *   cli row    label 1-3   path     4-10   action 11-12
 *   add row    name  1-3   path     4-8    button 11-12
 *   verdict    label 1-3   select   4-12
 */

window.__ModuleLoader__.load({
  id: 'ds-harness-pstack',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ReactDOM = (() => {
      try { return require('react-dom') } catch { return null }
    })()

    const ROUTE = '/api/dsh-pstack/config'
    const BASE = '/api/dsh-pstack'
    // DSH renders built-in per-turn usage outside slots, inside the footer endInfo span.
    // Hide it only when data-pstack-usage-wrap="turn" shares the same [data-turn-tail];
    // non-pstack turns and turns without usage data keep the built-in pill.
    const TURN_USAGE_MERGE_CSS = '[data-turn-tail]:has([data-pstack-usage-wrap="turn"]) [data-clock="end"] > span:last-child > span:has(> button[aria-haspopup="dialog"]:not([data-pstack-usage-trigger])) { display: none !important; }'

    const ROLES = [
      { key: 'feature-refactoring', label: '开发重构', hint: '改代码与结构', shape: 'single' },
      { key: 'bug-fix', label: '缺陷修复', hint: '定位并修一个 bug', shape: 'single' },
      { key: 'perf-issue', label: '性能优化', hint: '先测量再优化', shape: 'single' },
      { key: 'hillclimb', label: '持续优化', hint: '一步步爬到目标', shape: 'single' },
      { key: 'judgment-and-prose', label: '评审撰文', hint: '评审与文档', shape: 'single' },
    ]

    /** The three capability tiers the multi-model jobs draw from. */
    const POOLS = [
      { key: 'strong', label: '强', hint: '错了代价高' },
      { key: 'medium', label: '中', hint: '要推理但范围窄' },
      { key: 'weak', label: '弱', hint: '反复跑的活' },
    ]

    const S = {
      grid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(12, minmax(0, 1fr))',
        columnGap: 12,
        rowGap: 10,
        alignItems: 'center',
        maxWidth: 960,
        width: '100%',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        boxSizing: 'border-box',
      },
      intro: { gridColumn: '1 / -1', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6, marginBottom: 2 },
      divider: { gridColumn: '1 / -1', height: 1, background: 'var(--dsw-alias-border-l1)', margin: '16px 0 8px' },
      sectionTitle: {
        gridColumn: '1 / -1',
        fontSize: 14,
        fontWeight: 600,
        letterSpacing: 0,
        color: 'var(--dsw-alias-label-primary)',
      },
      name: { gridColumn: '1 / span 3', lineHeight: 1.25 },
      muted: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
      field: {
        boxSizing: 'border-box',
        width: '100%',
        height: 32,
        padding: '0 10px',
        fontSize: 13,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 6,
        minWidth: 0,
        font: 'inherit',
      },
      provider: { gridColumn: '4 / span 3' },
      model: { gridColumn: '7 / span 4' },
      effort: { gridColumn: '11 / span 2' },
      cliName: { gridColumn: '1 / span 3', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 },
      cliPath: { gridColumn: '4 / span 7' },
      cliAction: { gridColumn: '11 / span 2', display: 'flex', justifyContent: 'flex-end' },
      addName: { gridColumn: '1 / span 3' },
      addPath: { gridColumn: '4 / span 7' },
      wide: { gridColumn: '4 / -1' },
      actions: { gridColumn: '1 / -1', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 12, marginTop: 16 },
      dot: (ok) => ({
        width: 7, height: 7, borderRadius: 4, flexShrink: 0,
        background: ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-idle-primary)',
      }),
      badge: {
        fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 4, padding: '0 4px', flexShrink: 0,
      },
      primary: {
        background: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-bg-base)',
        border: 0, borderRadius: 8, height: 32, padding: '0 18px', font: 'inherit', fontWeight: 500, cursor: 'pointer',
      },
      ghost: {
        whiteSpace: 'nowrap', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, height: 32, padding: '0 12px',
        font: 'inherit', cursor: 'pointer',
      },
    }

    const SETTINGS_CSS = `
      .pstack-settings { container: pstack-settings / inline-size; width: 100%; }
      .pstack-settings button:disabled,.pstack-settings select:disabled { opacity: .55; cursor: default; }
      .pstack-settings button:hover:not(:disabled) { filter: brightness(.94); }
      .pstack-settings :is(button,input,select,summary):focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 3px; }
      .pstack-settings input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 1; }
      .pstack-settings summary { cursor: pointer; font-weight: 500; padding: 10px 0; }
      .pstack-settings details[open] > summary { margin-bottom: 8px; }
      .pstack-role-row { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(12,minmax(0,1fr)); gap: 12px; align-items: center; }
      .pstack-pools { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 20px; }
      .pstack-pool { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
      @container pstack-settings (max-width: 600px) {
        .pstack-settings :is(button,select,input:not([type=checkbox])) { min-height: 36px; }
        .pstack-role-row { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 8px; padding: 8px 0; }
        .pstack-role-row > :first-child { grid-column: 1 / -1 !important; }
        .pstack-role-row > select { grid-column: auto !important; }
        .pstack-role-row > select:last-child { grid-column: 1 / -1 !important; }
        .pstack-pools { grid-template-columns: 1fr; gap: 20px; }
        .pstack-role-head { display: none !important; }
        .pstack-settings-grid > input { grid-column: 1 / -1 !important; }
        .pstack-settings-grid > select { grid-column: 1 / -1 !important; }
        .pstack-settings-grid > .pstack-setting-label { grid-column: 1 / -1 !important; }
      }
    `

    // Inlined: the shell serves this bundle from dsh-app://app, where a
    // relative fetch or img src to the Host 404s. 14KB of base64 buys a
    // face that cannot fail to load.
    const AVATAR_STILL = 'data:image/png;base64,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'
    const AVATAR = 'data:image/webp;base64,UklGRgA3AABXRUJQVlA4WAoAAAASAAAAPwAAPwAAQU5JTQYAAAD/////AABBTk1G9gYAAAAAAAAAAD8AAD8AALQAAAJBTFBIuAEAAAGQW22b6kbfzL1WA6YCmGLqw8u8Ndi5MsuR8luJqQM7ohKWOdPRzP9/gXi+LSAiGLhtpKgd3GOeuSdgCoYaQL37rHN584/u/Hdz2Xm2O7QzAQUYKqA6PLvrcQJ7d2eHgz2aPaiB5ZM7krRs5gO4WTaSvDtZBurZEAOW2l9JT+aTjFty8mt7CSHONvrxE5mMU9IS+enjLIM11s/J5JyBnsjz9WklRDz9ORLNGPx8ihim0y6ZWYCZ7E4joULD7CxCz2xQhclxwz6Lsc9mUhhqNEwsyMRmwkNQozsclwy7Y7dT4Yh9Lwvv8wjV6N2Old/mZGGx3yuIIz5eM7M4M69jNTL2jokCJr4bGgpx/ouZAmZf5mMY+PbAa1wbFUJY+umugfvPpRDmcDzwKneMudh6dFPB/LEVsUcjZcI9oDPIdWkHrQeteWht9yhlb/vVwCvdq1NmJTJPL9Xm8laN2390JZz/KKfLVQ/KqZ9FvyL9fat/bvTPrf69oX9v6d+b+ve2/ruh/27pv5vy77a+bpDXLfK6SV+3yetGed2qr5vldbu8b5D3LfK+Sd23yftGed+q7pv/u75d/t8AVlA4IB4FAABQFgCdASpAAEAAPnUskEYkoiGhMfxraJAOiUAYzoQQ3Bf/UAbzFUmfWu+lPa7KcfouJfaj3wbMfEn2y3HzeXepF/aPQw/3vLj9Pf+P3B/5h/XP+XwMn7ANdIQvVuXn/ToqMDBMj+IoVgWQvmAMuRHlRPKfHMpsUX1M4KrlFTNGHkMkpG1khX8Cn1H2qq4NOJNdkLsiplzFnNellCNxjOo2ywVXZbekPZqpMhoGfJyGZQbslX0Fu+ny0NwAAP7/vg7zqrrIGZNDckmiVMdf07qQfYgqWaifrW//vcrgmyUH9prDJ+bI6ff5NCwTMtkK1KgZ+Dj1T1/hqWdQM/vRpULAy67NP6KxvXpc1R1lo0dpuufGhXDPWBPfuT+4OrW/ftOt77TmkKhbjzzhteCa1E/LZ7MjvOBEnc9W5cNTVrm4A3Fhz2mYtgbGyMtif9IHO+WsyuvlXrfAHqP/hzc3Smr/GEDFbdP/x+S1XpAWwZBtav/eoy6zC5Efrz5626Y8sDJCIH8EwHXj3yDyZHhDzZEh4Ma5OcUx/K19T6fw02pkR3nu70GAWlgRuuebyrhUeVLkTzA//FabX3vXTf90ZBzMhv7r6+/inN8v24at2reDpOvOwr3TMByHkdk/958xdvpV3QHtKf7hAwsTmrnUlZTLJ+pVgdr1ATT15v2OgPFhTzaR7hSagvUsLRdMUTpnR1LTwiEWIDCFKRB+UATcl5gCP+JYSbkEx7/nwOfUa7iekhafikQUFfg44+F+4P3wW2mJOkF9ePxvIPCF6KnMmR95t1NjTWjwUHrQ3XrzQK8O/UwZxo8JigzwX7WMHylhHW1FxBGERU283f4J9NzVEHu63Qq26rHtKifJ8rIt84hcGj/YFnxKerEaO2NrWQNektWwv5cBYWj++oZ7V0+7zX6r/iQ3KBtG0isSx1RB+a9me2MdnBN0tyzJxq5Rfi33HfqcFtLaHRcXQ6GglMPLpr9KqzSbUU4kfHHqVrWElMW2DBqCcbU8QMtYr/YvkygkESEpxFeFr2Ye1pv73SXziZ17D0+KQ/qjTfhKMkqr0bNS1nUfmLRw15qTNedrA0mU+nYuvXU0rv3TyPuRqje9cVwQ43n6JDgrcywkyqSqkO3o7UlJiBus2nnNAPj+iCkWTPY/PRcJDfO5huSMmYEbm3f1Xqj3+fuTUgjdvT4AFqPzw4SRtAwfOBvA6mmZomuN5I8bvcI9ifef4I4maZXlD16kuvbZ6Qs6TfFOSZHaF08yH166WHba9bfTUtGC8c7HNKt99SBQ63+pIJoNarRu4gMthwUi7eoqRsww4MEoYjpC0UwH2x0xdpatxWqjfTuui+yRZe7wVgyq/dHc43SF5O66uk2qrJsVdQvdyP0W+nnKstwiH/3zHiDswL3bIKPeY4fojjem14fyCvnZad+3YQkCOZf1Kf8duPELAMc43xU/HkcAlTEmQJHZbbgbjGdP+q1dY+JX+tCBPI1sK4Br+ZuDiVZymAIQhw8YkJmMqBrxEML2ZW29NIscwk0ctnFO4gL99Hd/9ETFPAqgeSy9UMree6aloaAQD28vvqTx7ym6d18Cc5j9uKmXex4DdtZ/a+sP/UGjapTP2v1jBB4tEC9yvUOwVboOOpRyMXaQu9Kcbd7zN6ShqxVELg57QB/5nMjYjiO3hBFOy/yWL/OgNSCiwDStqRF/dWNNQVJ0cE1ExlqFoun1wtQTOJtu4dY3eFcPMG/JNkuhNj988AAAAEFOTUa8BgAAAAAAAAAAPwAAPwAAtAAAAkFMUEi4AQAAAZBbbZvqRt/MvVYDpgKYYurDy7w12Lkyy5HyW4mpAzuiEpY509HM/3+BeL4tICIYuG2kqB3cY565J2AKhhpAvfusc3nzj+78d3PZebY7tDMBBRgqoDo8u+txAnt3Z4eDPZo9qIHlkzuStGzmA7hZNpK8O1kG6tkQA5baX0lP5pOMW3Lya3sJIc42+vETmYxT0hL56eMsgzXWz8nknIGeyPP1aSVEPP05Es0Y/HyKGKbTLplZgJnsTiOhQsPsLELPbFCFyXHDPouxz2ZSGGo0TCzIxGbCQ1CjOxyXDLtjt1PhiH0vC+/zCNXo3Y6V3+ZkYbHfK4gjPl4zszgzr2M1MvaOiQImvhsaCnH+i5kCZl/mYxj49sBrXBsVQlj66a6B+8+lEOZwPPAqd4y52Hp0U8H8sRWxRyNlwj2gM8h1aQetB615aG33KGVv+9XAK92rU2YlMk8v1ebyVo3bf3QlnP8op8tVD8qpn0W/Iv19q39u9M+t/r2hf2/p35v697b+u6H/bum/m/Lvtr5ukNct8rpJX7fJ60Z53aqvm+V1u7xvkPct8r5J3bfJ+0Z536rum/+7vl3+3wBWUDgg5AQAANAWAJ0BKkAAQAA+eTSQRiSjIaEwGAz4kA8JQBj6JTtvXYBIAOM3n99L+1nKoaLfqOKX4A4keBzgf3lOHm8A9gD8peg3nj+kf/F7gn8x/sn/K9bnzjvZy/YhQaFKfIOO//eFsiGZg0VKUC/LL3vh+9/IsvHfukj5WritR/s4kaabgYFIz9rqbhgpg+E3+MhumBzTvMl2U9BSMFex52jdIC4rNevS11hklFB1uS88d6+zmDhk+NFoHa5FzcZm+dAAAP7/UAHZt1IYoq+nNNiYhc8g3QcWI/KtduZde+4nC7zN39DffFvm82CyOOMM1aUMk3+fcfh+GVnftt7xgKCBl9FoL1i+WgRcTasseGX46MfYpq0KkIb5bKQoIchQ3ZQRl35U0jFcFD+cF0zm4Cy1fA2HBhlY/r9UcQ432wzZ0OjbKUM8EEQTWC+o78L9Zw/9HWzF13GzqufG5HGL/8MB7Y3U8vTPGYSbZBa0m+GfL0T4nz1x66qhxnp/5kINpck1kl+jGhznCQizYkP26duOK3M3z9734f03G1EFjLkUqn7xv8RCvIk7dPAGCZLyW2Yf2TOliJUjvzsceGkmf9mumuI/R1AfPYF7f4yUUsVwNdvnmyLXqyKrNWNsoW+cUJld87G0G8k16V+DAL3VFn6L5yE0XEfe9hFdFLetvx8PaJaMgfAa/S6uM8cJpHt3boEQdNVjzXvWdBWKLGBLcvXrLyfKqFpWl+WXS0Vfh3stlTylcKTaPwZwT2EbvvisaVrhZXrUH3sk01caNUAsv+s83oHhAJGJaUpn8Zxy/yQE7wODo0MX3W1nWe4EG4rWhjks3qj0a9TPcD8/oWZ6mgW+ijztrWmxVZBV8NkNa+1jdeVf4Io0Uj9+M32qyjFZcPtVVaBnwhwc90B3Od8WQQdJ9hzJzhvuv+mvSbSPB+yeec7A03ixNoa1apgkVJQyyO4XUxEeDf1CNpgxtwpimV14x+GLFw4sQLUoCfUzmybPJgbiSXEytZe21jScHaTV1SL/DIup70fFiKfvNP4wLAHNM8qfFUNC8uS+HA2R6kosPeRXkbqEboIzZhR21mhcouWsX6VVkcdxVEI9KiAJwMOXW2pr6am/FM2q711wgH1XDQec2iBUigNM3p9XhY11hns7oz+ooNhT6B3d72CVw2AQFnzHNOIOk50Nn/DpAYZb6w6lSoz3Wvti7bOHFOnEH0XIuIwXcXXnv7ggLnLd/Hh69Eun7EnbMYqw6di8H/8Yo646Mq2jMz1K4LR+sh8/OJ5LEXtKrp5jbP0l5C/HAJSGFQqn0soOihugsTxPbEBoDUK6Qris6wBzjZMUuuBG0dz7arGnJa5/1f6zVH6Tn9LOGAIsjAZHBPvPYYRVwEpOgrbkTHTRG4FE1w654OoClykQf/XW5ILMRwZJwOi/tbbx8OKSVTruxoOLv2bpvfOKSTu1tDhtzV0m9T9BMFhLQLv/oVATaJAN0zr+UmMBASii3uCBH1Qi2GuvrUqQPHhzdFe0iPUKkAU+9J2dKZUBLvvcJx8THX7DZ7NBvLAqpf2gAwdZe4oDc7YTChwBnpQn7GRA4kywoec0KQUBrBW5d+5C1ZApVjlJA5gXp9gbd1VyahBfvgUs3CIFCMeSBDAROEcekgAgr0pYwJRRcrjvUCWIKdRkAABBTk1GkAYAAAAAAAAAAD8AAD8AALQAAAJBTFBIuAEAAAGQW22b6kbfzL1WA6YCmGLqw8u8Ndi5MsuR8luJqQM7ohKWOdPRzP9/gXi+LSAiGLhtpKgd3GOeuSdgCoYaQL37rHN584/u/Hdz2Xm2O7QzAQUYKqA6PLvrcQJ7d2eHgz2aPaiB5ZM7krRs5gO4WTaSvDtZBurZEAOW2l9JT+aTjFty8mt7CSHONvrxE5mMU9IS+enjLIM11s/J5JyBnsjz9WklRDz9ORLNGPx8ihim0y6ZWYCZ7E4joULD7CxCz2xQhclxwz6Lsc9mUhhqNEwsyMRmwkNQozsclwy7Y7dT4Yh9Lwvv8wjV6N2Old/mZGGx3yuIIz5eM7M4M69jNTL2jokCJr4bGgpx/ouZAmZf5mMY+PbAa1wbFUJY+umugfvPpRDmcDzwKneMudh6dFPB/LEVsUcjZcI9oDPIdWkHrQeteWht9yhlb/vVwCvdq1NmJTJPL9Xm8laN2390JZz/KKfLVQ/KqZ9FvyL9fat/bvTPrf69oX9v6d+b+ve2/ruh/27pv5vy77a+bpDXLfK6SV+3yetGed2qr5vldbu8b5D3LfK+Sd23yftGed+q7pv/u75d/t8AVlA4ILgEAABQFACdASpAAEAAPnk0k0ckoyGhLhbccJAPCUAY8bcOACOF9Kz6pP7/zfFDtTbzhk3ii+sPlN8iDQA/Kvqsf1//g8r/0d/5PcG/WP/p9hP0Sf2Za81NL/OIWxWVXYnvGYfMadv0lBSLlOYxB5oRyE2lw8zSAjHtsEVz9AKNbnfWaw+QmWuRyFloBsTxqOEH8DPC6l6SY5eljMBxWA2NB9LgC6OrAXGMoySxGCgA/v92kehMQjUH1ewVmlmOl8eNis92yeOtPy8c+x12CzB9gI7K/5UFsw+DEMk+5InLGA+rqm1eGl0kSoI3oajCYRMxFb5115vmdq6NfVZ4vrVF6f7q6uhWYY3pjNgCGGw8yxIihXy4JEDXWgJM9fnyDsJMuHuYIxEM3C58vY6Fwjw3c38z8LAb07cAx7HiY6kpgFnJho2WCL4sr//z02iKdIIpC/BDLxHIkkLjPXdHDugSf1i6s/koR0yfqRvS+26KaSSYx77XETNfLdqAUxV+j9Sryq43/QCYXWVCre9vb9gNxacCIuKHb8hGx4xLTYfCuaED2IcIjIHf/1a3TpjScq1ssRf3Mf4FxDar+kLi4t9i2rtxArb50T3+cNR/rnhwWzkPHrvlg+JW3nUk59b8r+oNLff9AetVnTnUN2K2m1OK96AO/EiE7u2OAcr6T7WTtklOsFz9uzlbU+bxEXOVlH1cRp532hh1MW4LyQTr9fzbiYigyrq8m8sv7f56Wsi3QkAuxVLr0FllMPnt9BBHQ1EtOeqw8muaXgHiCb8k/5OBRx2F/tmsVX5oBsOayGGH1ctL3Jo8M4qUBw9NMMIfqAVhuXpQhGXUFdft+sTk8XzFMQkmvIcwZSAWI7q88xU6cLdeDxtfpecAVVCiUKAuncm0UOznUAnPNXG0D96ErP5oPsqg2SH8jXBHUub9OMXwUzA6hntv5T83VP25r7zNE0TGthNwE9gncBmye8LO4Qv7F8HQOtI7LslwvjCdga2851gZvnvrxyZrxwUAclvZXVMqqh3E0M4BQtmrHUuiaNWoPkCEKe7KoWVurPD5BiCZd50qCybzBl9/V1nQK7hRPiRIlqRfMNksulU+bqBlPt3ztgLemTLS6PlVX/6OwPZHKgoCAHW+UVxBaXQGxsA4s7gyHAdvdf71hdum7fJjqx9DR0uGR4dJkEZZnOlHeETAZlHfYM+TCS9+uuNcArIdhe/vHursvspt05o9a1wGURv27ePaH36XP+Yg1asjDnC2DKBa926Yx0adEAUQki09qVdzBkZEEvdOzs4QXZmavPkJXG0QL0Qny5dKdlzZNw1FU13OKwKpqLz3B/azYdAixMIP8E95d5uakkO2rRsY/lnn6pH7rAHhndP2c+GEC+2gbKANU//y2fufBZIe9dP6gv04X+iGA9u0gfu6eHAI4MK7/0geO2OBqu6T3hbqA4QN6ULKK0xXSQjt8PgVSRvPjqrizSOAQEXJVM0W3KPWOlxr1ZETBkzhiL+34jY9u+9rca5URPiflualY3KuN/Iqm34fSWvZoMmR7BJ5sfGKbfpGsgWGUcUtLctFdH7vIzM0Q5eS8Tsv+qNZQo3bhDbZJxuuO+ZAHLl51gAAAEFOTUaoBgAAAAAAAAAAPQAAPwAAtAAAAkFMUEijAQAAAZBb29byRvcDqwFTATgUUx/MUIOdKxs5Uv5XYurAExlKGOZMS9/33h0Q/neURwQDt40UtQN7zDedL2AGhgwg33jQOzr9RXf+Oj3qPbgxcjIBczMkIN3ZPxtwCgdn+3cSkOYdZGB974wkrZr5P7hZNZI821sH8jyIAWvdj6QXc06hW3HyY3cNIc4z9/U7shhnpBXy3evZZ2ZsH5DFOQe9kAfbs1mIuP91bDTn4Ot9xDCL98nKFljJ/nQLCQ2rsxV6ZYMUpo0bDtkah2wmD0NGw8IWWdhMfOEz+qPjNof9CcdJuMuhtwsf8i7S6JuNje/mZMtm3zcQR3I8YWXrrDyJaWTeCxYKWPgCCSEufzBTwOzDckRC91/WpC5CWPvqroH717Ul7P7LqrQbO5duKphf4iaNlBnRY9GhsHOhDdcGlPKJMpP2hlWJeiQOb8X4RVfCKabLschUr6Le0dFCfyHqr1P9Z+hcLPIfUf03VlcCdRVSV0B19VVXfrXqECsetdoSKz2xylQrXLG6Fit7cVch7mi03ZS4kxN3kdoO9r/qnsWdOwAAVlA4IOQEAADQFQCdASo+AEAAPnkwk0ckoqGhMBgKAJAPCUAYwENp1Vmbz4L8lv5Xy9md8XG0/v7GWuJfuQP9jyHVAD82ehh87+fH6U/8/uC/qj/1vXG9mvowfsQx1o5SR0sX/X9NqrYBlOaIRAnHV3nfO0ihCIDxIUILzjZksF4zRDfIYQkAp4UcremRpGzmCQagaMrVvdz8qsvfRLbYHRlUrdv/pJiEKcdisl3VbLCBwdHLIW0/pebWI2ydv8AA/v9qdd530SVw9NpDOToukwChJkhCWTzIQhcfy023a8QSo374ynz/lPVrf4lJRIqKbjl7UrO63UculiDK/HQIXAle1qiPb+powiCXuAffwqw9fs39LDOpJmhSB8sXnClB0TncOnbuAzaDMzXb8DbH2FC3/CGto6eSpzHJHnEKwdzREyw3MavkJIHN5SyH8jJxv/yr/NMMvqcePB3//VZmiQJ6TSGg30LGPk3vNFtC2p81bPEDFabGk/gJE/yjf67f5CbPKnh8+QaK6gHWOGKLw0WDD0GboLYAe/8qXIIhIFjapVky/dJxV4InS0fvB2KZ3UJ/8PUTMs0BV8p+wf2+E3aF/stnDH5n/8f8X/D/EvZgXupGAYPCz712Qh/TTBV9+iFM/8ckfRv/+NkEiLS+9dD9zhdqCfDWrmU2J8agE1eCxiPPdH2cs6bQpdvzJkvIrM4rt34dzO5VtVwNglbLjL79vey/kSFx2eppgQ79ZCcp8atcBqGboGtoRfOLVYnaTtZ5jwxprDYtsjeAOv2nKIyi5rgVY3N3KM6dX57UFb5eu+YWe70LYWVc8stwNvmOqhwGgUQTlW9kRbtDdnijsqqS1crWjlXni+mJn4B5p+HkZATtoHaynS+JO/33+XHwHgtf0wzV/Z1F6Z3KAVeiiP+4CgDXXLnC4HTG85rf4iUhifeiQGEB7WMTY2arfj8kcxTIhBrzu+u6MSR59JAlKzBh7TxWsFWtWLrdSqTxzoIYrGUuH8bWfgElZK81G1be/Q2ximq/HoNWXf0Tbze6dt8eLnyS2/5m1OY4hQGImrvAxxZ4O7sArOO0hAKxZVEfhJPLJL5roc02dxqy0lgJl07i82XHzIs7diDg8nxm5jYaP6W82V7H/lLYEsTR2nqvUtzrsTmXTapkKHjN8Mu6PT5Zw8rbXn6shPRpv9bT7lQfoTUtt01DOtzK0FA4CFeRdyWpSpsjVTH22MSm+elJuG23Ar1XsycIlhCCXxdhj9X0V69l3yoXZOb690SQgsvDmFctCLE3A60TxZ9ESlD5eWu4qB5f2lnOfcAZkVpRQHfb0xGVwjU4nsqFMinJ7po5U5NYMSBk6mI6IaiRIozPwrGxE43W3PbYX2+aXRluE4FxGDhFxwoeCCZ5r3eTSH9hmTQUoVRVKvrJ//X3gRPN3XdD3a97ZYJWB3kRn8C69IOdRRKpaQANCbEAzcpNLXPaht4UXbhfH/MH4Jh68mCNuEuVaq9TwYs32WSx9F7GbliX/DvZN+DF+Fp/QGzQAEwptBumS3OwPqXLDbUQ3kGM1YeHBIJVkSx3D1H2JHyz8roZLeKAY2sdfv1l3w57W737arfpyWr6DxLtukA1A8qjFvSDX8wCyJjW9PgsjnrRjLB5VuN+fU8LDgItRMMLDZG7Xx7QuucntaPTAAAAQU5NRjIHAAAAAAAAAAA/AAA/AAC0AAACQUxQSLgBAAABkFttm+pG38y9VgOmAphi6sPLvDXYuTLLkfJbiakDO6ISljnT0cz/f4F4vi0gIhi4baSoHdxjnrknYAqGGkC9+6xzefOP7vx3c9l5tju0MwEFGCqgOjy763ECe3dnh4M9mj2ogeWTO5K0bOYDuFk2krw7WQbq2RADltpfSU/mk4xbcvJrewkhzjb68ROZjFPSEvnp4yyDNdbPyeScgZ7I8/VpJUQ8/TkSzRj8fIoYptMumVmAmexOI6FCw+wsQs9sUIXJccM+i7HPZlIYajRMLMjEZsJDUKM7HJcMu2O3U+GIfS8L7/MI1ejdjpXf5mRhsd8riCM+XjOzODOvYzUy9o6JAia+GxoKcf6LmQJmX+ZjGPj2wGtcGxVCWPrproH7z6UQ5nA88Cp3jLnYenRTwfyxFbFHI2XCPaAzyHVpB60HrXlobfcoZW/71cAr3atTZiUyTy/V5vJWjdt/dCWc/yiny1UPyqmfRb8i/X2rf270z63+vaF/b+nfm/r3tv67of9u6b+b8u+2vm6Q1y3yuklft8nrRnndqq+b5XW7vG+Q9y3yvkndt8n7Rnnfqu6b/7u+Xf7fAFZQOCBaBQAAUBgAnQEqQABAAD55NJNGpKMhoTAYCgCQDwlkAL0BuPsm7Gt5qxD1Qbwz8Zvr72i5W7Lb9HxE7VP9134TMfFB3JHFo0AP5J/cv+t6kOdn6V/8XuC/y7+n/83sceiX+0rHWmcKz4WX9+/xxS4o/nIxQBvy719ebHVEutTRfJRQag1WdDunPJkZli/Zv0XP1N7BJxpd3kKV4JfCQRZwdDW1hV3r1EJSDU9jZr6B1dH8J2MnfzRf83GCdEzdozaRc3zQrt/oF0n+QgnvpFAA/v5+Ws5w8XAbIKj8jiKA4r262UVL1RlLh4/L+ePPH4TueWK2el/mIHq//x0SiReX8uUMpt5DweeigujEF4jNsyHYJ15TQfWNUp+wDsPQASoiDw0e+L4lmDiouI6koQ4+4t87XhYSeEOlyjGG/gXgWbRFtJilaxXJ81LEx0nG1TJIqzdNS5a+4T/D5aknzVgWn9MWm8WBtSCtXAM55XZrqRC+GtwZZvhrKqrX+pQf9QqoYs9LBe15i3ETQZfHAj9qvLv08x1mvnmAR5RekAGYUWqCS+FrmrWwGas3XKtK6vdtfAwFUeuspd5WqH+8vv8CeweLpVQyB8N/TEbvlNHSBeYFG/7dWxQDM8IMVP3kSO273/+O3vD/3P/f/ZV1DoAGfiavD3AH39KIwj7RdeD/aSjL2Ts9Ht/4NX3btM/i2WFWhcn0Yj41Crx5CH2ZHHU+Iw+jzxvKixH0Nt3IJ3eMmwVyEGx0XN7kg8Cruk4+x659zZWIN9TiHeNI3on/oc6A2/l7589yApEKSvd9S/yCIyRc8Pe4868ZPEOj3UZ6RpV+pDudMnOTnMrPGdalIjDUFs2Rnrzyl7sLQcOoNg494rMxFwF30evqoooq4POQmMq78NkCT180/+Ms6VmJlEIPwwjbcG2oAYoN997/izZ9WPuKn7vWkj03sRVkOevf18q7w/cnk81bZciRACfcHn+9P4x1WpJacLrEUd8ChITRKs4LLjCG5yhS7hFexyLr4zhk9r5F1jhxpbAo953JFycv3we6C4dWg2IWvjR/wfMC93vo8GegySbWOHHdC2qOqJtHsfL1u2KOcEFUa9Ew5+g2qY4qx/y3eFHJbVbnILJ6X8KgDzBLj6mvngMvZLqXolgerCYPeDgItFfBqzJkJCA9XbHCB1UWzWZJlsQfVMOYr1bf7YHcejOehLzgyNvRc3aEm13jTCWLhXDhFcMTDx//LqNIl0bjhICdbskQjsO1xvd6MU140QO0+xPCM8Zd3vZdsizJ5BKn+JDx+263+E9lJEQO4TnDH5AbO6I3nfGkQPJI1f0X1afLTuKsu3Qyop9ChXDpfPYfeeglKfyM2ZtO6bbARIL9G6qmmrfzU59G+Ct6t9KlGQBsKRQFAIhAmQYiH68yxBL3PjNLTJJiM4Msha94heLu87h/IMpELuM5XqhbdE5vrUY/BctkIdbGGxiSHVrbOZ69xLnF3pJx4aRd86KPkOd5Yv2kHCmhRhXjoH/+wAgBRhDTZ4/GvrnSi4wuh8ih2Gn2zzNFrpjatvCv/RFHLhju+ms6CWV2TBsXHEo6gAVxM0En1yvXShMtUfnepXmYJlC70FWBqLjUiRsMNIj+P/ZeBYppNiFN85q5cRGo8TUBVpxmt0FMd/DG3c2z4wFG886hv4lT8mEilF+vFYljWKLulXgf/0vNrQhrDDMi5p8ddL78pKfgNEVpuX8C396IbEhut76f0dBmyyw/REzvHNb+ectxdAAgIbenYXGCEApYujJfGK/3SCrYgChZVGFY0QAwx+4x2Zxsu27JRQpYCWivVdMfsjUIkABBTk1GIAcAAAAAAAAAAD8AAD8AALQAAAJBTFBIuAEAAAGQW22b6kbfzL1WA6YCmGLqw8u8Ndi5MsuR8luJqQM7ohKWOdPRzP9/gXi+LSAiGLhtpKgd3GOeuSdgCoYaQL37rHN584/u/Hdz2Xm2O7QzAQUYKqA6PLvrcQJ7d2eHgz2aPaiB5ZM7krRs5gO4WTaSvDtZBurZEAOW2l9JT+aTjFty8mt7CSHONvrxE5mMU9IS+enjLIM11s/J5JyBnsjz9WklRDz9ORLNGPx8ihim0y6ZWYCZ7E4joULD7CxCz2xQhclxwz6Lsc9mUhhqNEwsyMRmwkNQozsclwy7Y7dT4Yh9Lwvv8wjV6N2Old/mZGGx3yuIIz5eM7M4M69jNTL2jokCJr4bGgpx/ouZAmZf5mMY+PbAa1wbFUJY+umugfvPpRDmcDzwKneMudh6dFPB/LEVsUcjZcI9oDPIdWkHrQeteWht9yhlb/vVwCvdq1NmJTJPL9Xm8laN2390JZz/KKfLVQ/KqZ9FvyL9fat/bvTPrf69oX9v6d+b+ve2/ruh/27pv5vy77a+bpDXLfK6SV+3yetGed2qr5vldbu8b5D3LfK+Sd23yftGed+q7pv/u75d/t8AVlA4IEgFAAAwFgCdASpAAEAAPnkykUYkoyGhMBv8AJAPCUAYdJCI4ouOm3yUe2ZNtJn+j4nZWhlriQ0t3yr2AP0R6En+55bvpL/ye4T/Mv63/0vXD9in7eeyq1dqaX7+St0Hx8orHuq1ZhE3UdMvNg9zQlKPc1Y5BjCbQTpEd/Yn+DW3DZjo9SxU9TZ7u8JncV+7yTxI7JOB9Z84TPP0rs2H2tKrRT1Zy7TV5xpPj5gKOYS51q+viuBgE7dhOaNJ34wA/v+1JvnTbAOzSoQh7IahL7NB+kGA06HvPKEMdBu1q24An5nL/lpXQ135AOlF/HNHhbvpTdEhNhzp5T+GChBflOyT4C6w+DKIV7CH7F14tPP1s8jqgErm//lTKDT39F+rP6lsqxnkPsyJXrnI7Fo3q0bPac3KvXcn6i4oJtyb8rmo+Dk7EM+BCCT5OaubXjEWKqn6IrYBFnrXMjo/Yl/535//my7eThQ4P4hnDw1d4ngaoz4/VgL0H/rRw+mALnNOKjZIL7vENMHuvWyS0sHkofWPBAsl3z6CO/L+aCBk86eo27D50vJgk675wydan8Fv4BuP5purxLizb9Bfawr94/OEXwzcpl7/1E/tCzZVXW220/PXYMleGYuqBJ03GDXsRP8KxvshPppJxn3bhSaSAaDHjjjxn6HSJejkloOzrxcZoSvQ4todIhDySHodA3pxNiVKWRWEdNUzFz11nvSfm2RWfOlZ0C86tKVdMZ4bAs0fQf3D6gWqgpb3HRVEsyU0nqk6386cujs/u/WWkzyfnBDlgL0DvaTidmDS42CpZFt/PEJbnF4I+4hqzRiUawl8BYEQLbcbmLklVbxUtRLejEilpALhBV90jektVbJJHYEgYzAsG5FsSCUaas6p7/TetXXpGme3cYVUdL3Nhnfimas055w6XZmk3nPNecx/B1C6TgWKwv0TkW1rVEc3bv/AVncb+1ybFdK08F2zA5x46e+dM3/uk5k3Wdyf2dwhW17V7fdWr0r9ME0YDkqXyivxVNEtpwijXe8cQ+eH6ciuU/M+7HsxeuSfnFOu3yltup7fgA7+9iBvSrp8R35lO4HR06/ZooZr+PKtRW2LLj1Zk/XXZ7ItwKyc8qJz7sgHhn9Lw7p2a7lUeI1wS5+fmbhlynWohYMWuUlAvEk3AVz8BulCtlus+socBUG1Bi80MJl3JaLRRQU9ioz7Nhnpk6CNP7eSX2ZcBVb3JeYwKgaWkCgUWsV9UQv1pBk797oMxS120xpCnUGzqEjGsZWof0Ae2su5PaIEd87Vr58RVfeOXSLGJNL5WBtR9PBSmEolMq9FiF323+fkj9/3lNEcNkdUdJB9NQfI7zAiQgakqWYwzkchTSI9zqLMd7Pm52kur/uYfQDYPhcfWyNmpQBIRS26dzhNDnUy8cv+LNdcNQigpxSLW4VZwSNaUeGaAQErM4OtfC5+tD931+ab1qtxpcmXdbea53d9ef57b8cNwf/gxy7/hDad97SDlKE26V8LedHTddn4vbdyTl1xgOWouCaeJm7o79gIjldDa+y+YpvSpzGHkrE5MoIvBFYX+88mfIq23Ya7elnY1TR0iJ/1X/+BLxTkTASeojxpJmg0UoMcuUun3m4ppOJXfPS4d8JrH18LrxwFp1Rb9HT9vocDukOjX4mxVF5oAG/lf89KtnGDdrrSg72Fvsrnhe6qLjieP0e4Ohirfg0g2pyokMpAMr9oBZWhfpKJb1hWpa6y37i6h7XaHDvMa6Ty4Rgl1QAZFHle64f36jpksUwh1JKFLq9jCTyYnziX+gAB6eqAAEFOTUbABgAAAAAAAAAAPwAAPwAAtAAAAkFMUEi4AQAAAZBbbZvqRt/MvVYDpgKYYurDy7w12Lkyy5HyW4mpAzuiEpY509HM/3+BeL4tICIYuG2kqB3cY565J2AKhhpAvfusc3nzj+78d3PZebY7tDMBBRgqoDo8u+txAnt3Z4eDPZo9qIHlkzuStGzmA7hZNpK8O1kG6tkQA5baX0lP5pOMW3Lya3sJIc42+vETmYxT0hL56eMsgzXWz8nknIGeyPP1aSVEPP05Es0Y/HyKGKbTLplZgJnsTiOhQsPsLELPbFCFyXHDPouxz2ZSGGo0TCzIxGbCQ1CjOxyXDLtjt1PhiH0vC+/zCNXo3Y6V3+ZkYbHfK4gjPl4zszgzr2M1MvaOiQImvhsaCnH+i5kCZl/mYxj49sBrXBsVQlj66a6B+8+lEOZwPPAqd4y52Hp0U8H8sRWxRyNlwj2gM8h1aQetB615aG33KGVv+9XAK92rU2YlMk8v1ebyVo3bf3QlnP8op8tVD8qpn0W/Iv19q39u9M+t/r2hf2/p35v697b+u6H/bum/m/Lvtr5ukNct8rpJX7fJ60Z53aqvm+V1u7xvkPct8r5J3bfJ+0Z536rum/+7vl3+3wBWUDgg6AQAALAVAJ0BKkAAQAA+eTKSRqSjIaEwGAwAkA8JYwDHZI3I79f78fJR6s9k8sC+e4k9qzel4MdtDx/cyr+3f7n1Ic5/0l/6PcF/mf9j/5frge0P0YP2Za82MAE7S5wziCA5iDEiPnEOT1oe9z9QhsH6qLquKGGLkzdOJVrZ905TNWumBEIbZmUuvM3gA+rutWOs6DT3LMhMe2AT8Mknyza72tkc8tihi1w1VV1Mhjxv9WGkxW13lVngAP7/jYnpQjiY45LOhVvEoDLTPXKQ30GBnx8Fd+fYgjNFQPmUX+bG7e/5Dx0Rfb9n2EpD1tsfr8DfYTEDyK6bDV7evjAkZH596zJA+4jFG0rJPK3UFbKt9ObxK1vQ/ritTZvKXXa8ZblhxhPR6cZQQD/pPUBsid7DW33sSysTctjmUApJ3r4nLXeJVluz/8xnkr2At9n3u9ESQ7//UREx/g0sgVcWTjRIPwLSp8YZtZLk2hmghsvRu9RFX+Y3X3Dj273N9nvXb1F99b3QR8fT//Ko38MgF3XvJtZsE9X5xbrLdcW0RP44PeKcJymtvAbWskQT/+QZxhNb2lVaqQqbI25NtW/yU+Er8KgBNWLfPbnkL9GRihxY+QZ8naXZ9TnLbASUgdRvWXthqVZ20umgX5tKZVdOreFdjCYn0xAksk78Q2u1RTBI/VQx6cXhhwN43/EZ/P8holbFAn7YvwIWNnO8Xa3em84b4v4sQmYesTEP56zmSUSkZhTvZM2JcDbEPLI+XtC2GKYvMZ892wEZJc22oy0R1DyldKBGDjIHxXwP7DrTFfJn6Cy4nZnLHW6RQPFrJWLT0LShQvgNMMBw8uart4vN8+RSDJINnE+bcGM5tPP460FkNxhg59dUPXgTzsAL6nbJLybeJ6uohN6jGS2SynmiX0zhwtlvsn/X0esi495+ql3yttFMjfWj8p2G+dzbqdt02+2PWvTeYamvj5kWFeFsrkcvVGO7hV5fHVEQ+oVzBUKwydQKZ4ZEnm95agEJ9MT1igv3befTSfEmd8+oz32lm5dF1++Mf0g4moKnpvSCzqArc54S+R1Va1lPxFATZZW5tldCpr+0FIzE0/LIfkuA4lC7xVH/5P7BQlMn2KsidjR+TbXV6wh65A0PNQk8eP6hI3RZzT6xjR0PlAlXbcXL+2HeexWhaNQ5q5bfvHWMe/WYmIzeM2kq5dWthqdsDpYApQF5gJzPpbbniFadKAiYrg2YOcjlQAK/lXNiTI/urNW7DhL4K7aM5xvt2JIHo033wZR4cv5P47hzWeWG7bvTcC4bYCwX+XYFt4heiK0+tyxkPMTvRFoEwTjJs5255ZQfgalAEFs4DIvi7rzJaKZLEG2G28UGemd9f/oJODHvdQgHIwd+XKjTzsXyThhKXd56Com+f9kAChyIaJ4ogIHIO5pet8MJJkhQ7b/vx3eFIjAgvSJSJLzx0lqs5TC9cFSkiQ1WSt6l2CzaKczKN9+S71oCtKj+DTnzRNafEjcLDnVZWqJFbf7G6J33lr8uhz+PGZjEBEKl1NBwLcjYd/RI1yWcJeSkV0UQRy7vduhj+TXLTKWJj1ZL3xdFWGbAaO+w+tnn+GfFmnootnm+4R72R2k/bpu+gNR/hPP3Sa6ITeUoa194IMlnjaB4IKoWXZ2A3IXlYTLSA0J+AAAAQU5NRqAGAAAAAAAAAAA7AAA/AAC0AAACQUxQSJIBAAABkFvbtupW54LVgKkAppj6YIYa7FyZ5Uj5q8TUgR1RCfw509C952yzn97+yiOCgdtGiprlPcbOF6QELopInF5unF78gxn+XZw2lqc/HIyTDnFBJMwfXbXwDa2ro/n3I+qsEUUGD64AQLOqvctUswLA1cGgSCwv72Sg/ghYUsM3mCYDHusD4nz50b07IClKogm42ys7GGX0GEiGDrAEHI+WSc7L0s9PrQ4bP5fEu+9zE8iogAw0v0suSIFsqATLKCS4r9sF2qiMNoqvmi6+5YQKSSi+eLijND+2q2w2P+0nyALaVq2sjQUJIuJl6LcaKsb099CH2p8jo3Iyzv372DYSCCRsi/O9D6oMqT681fX3mlM5N/DTjCOzHtln1UDytVtTllRmoKAhDSSeajfMYrIFIuvMGofIRJ1Si0uq/sHQnRhZZLiLdOmGTtnvAvkd7M53v3bTrd867jeW+23n/lO4/zLuP5T77+Z6Bq5XoXoksjejekKuF6V6YKr3pnp+aqzBjHGosRU1pmPGkv9NDEuNnQVWUDgg7gQAAFAWAJ0BKjwAQAA+eTSSRqSjIaEuG2xwkA8JQBhyN9lAejXXjmNPoD8w+z+VH/J+Vngb8NFF1M3im4IrxZI5vQhzs/Sn/b9wX+a/1f/mdMB7L37ANebGAAABBrf5541vxGWmi/yO76NkGH5P78vT+QeRNgWA3L7MeI9kSH43NQhSbtSe1nt5kVuPNrsAyYApqNxQVGJKIcDncVImaV04Gzugn3gYSY6m/jh8HDb61E1Cw/a5fdOHz42qfQAA/v+NielBRt4L+EIBbNmPxNU8iiVChwAUpdQNO0C33a6bB3A8Mas3/ITcX2oswba68D+WCoM/3sEITnKzWozdMAJ/sCufz7o4zpczMdykczu4PT77d+38pvC1VWIEBVYcLzL4UgS6NOeSv9WZ75JV0AtLeqaCt3SwlXXIcAHdsVP8E/WJLggQ2tv1+gD/ptqPsAumClXOPP/tyRL0P+GyYoOefCAkSVHPjc2k3Gbu1RsZl0Ha9Xt3lkfqSeUfJkwxDnBlYzEcDvmCL/WRk+KP/69/NJAij82+Qwe7NRUz1yJUT7h7mkrb+zy7KpkHk9bf/QDZE+uMMYXb9iETH/fR3VnGDnP2VT4hxRmGkNdk/xsW0f+lwyfsH0zSxYzBTOfPq53d6NVk71AtWLQPFCZ3IyabscxbVEd+645krAbEK+2CwFbL6sU4DlXP5V10SuM3rUk13AUO3/1lbq0UqZF1BnwVlwnryKZm0hYgzdnRtAVpCLdSIj+4Gf/zK9DkM46f8+ywNa9lIgl1LmxGYm+EdYY+mfTOq9o+MpuATM9IwYvPSvPuSzAvBovS/yg+nZ2neeEmFAAe683bGJmpbCKfiGbDM6++UWbblrk+Gt0Xyu7ME/m50qv9/vVLIfHZ0otfcLmROdkKUi8/YCYgPBPaMFAwzzfdKxy/PKHlK40tN6lG4DHB4YTEQhIdo+6LTLSNgAv6fkYc/jThWOz+TlJm3tTj7TMn5v+QRB5i7lT/NmRsIeBffTqtrDRMTPi110OrbdjBoRzDeHOvWam8J7z9+Mo14svBHNeDaLg4imOdzNqUKNGnOn6MqrOeWc27gTCDzNncklRVGV75BDBoxdxO9Y/mbjKYNHu/EWo8/fdE4X1/vGKJSpKvLVDGhDEjmZ8IPmwc/WqYH0XZxPSTqL+kckGCbqm46qyIs5OSFRDjei5mq73rqjTu8UFB44lhL3TnFnNv/3dAmSkEe3ySrIUu1Pghtw7PnP77ceTd06C+cRAm0xYNyf4QHg+ZBzVhd8HVYwMSUh+HBXX3XwSib7J6YnOrYgYyf05t4RefRgCzt2bCF4DepqEXlzTJM30RdgtIWfAtATzQld4vx/8YcVyc5jRIDCRJ8i+ByGAQ1SJDUTywsls/339bnt/aOfm3oLZVhJQDDLNoIl1bPIt/+nO5dEoFUIWhdgKL0BMvVv4o1OHDdDIyvtI7as6tl26NeM2ZdE8akk5UScLQeEqGuv/OMDbGme7Cxyd2ojYKI23d39OzdB22yLZa80elGz6xgvzT1HeDn94k1TaBvA8HY75cbzzDcZIXoTzRJeMgP7rbep9MCoiMeagcBoWfbqBNIjX6uFR9n0GoJYMRsze4uQRKZSHZEE38WwmR4v+vEaoJyL4AKHVXcx7sLKQBC5B/+rBqUFtWUTGKeR+vNwFw77g8ouAA'

    const MODE_COMMAND = 'pstack'
    /** The exit. `/pstack-off` starts with `/pstack`, so order matters everywhere. */
    const MODE_OFF_COMMAND = 'pstack-off'

    /**
     * The composer's current draft, so typing /pstack shows the mark at once.
     *
     * The draft holds a reference's display text behind an object-replacement
     * marker (U+FFFC), so a slash command arrives as "￼pstack" rather than
     * "/pstack" - the marker is stripped before matching, and the leading slash
     * is optional because the marker already stands for it inside the draft.
     */
    /** Which way the composer's draft points: 'on', 'off', or '' for neither. */
    function readTyped(props) {
      try {
        // This build supplies InputZone snapshots to input.left, not useInput.
        const picked = props.useInput ? props.useInput((state) => state) : undefined
        const input = props.input ?? picked
        const raw = typeof input === 'string' ? input : input?.claim?.token || input?.draft || input?.text || ''
        const text = String(raw).replace(/\uFFFC/g, '').trim().toLowerCase()
        return commandIn(text)
      } catch {
        return ''
      }
    }

    /**
     * Which command a piece of text carries. The exit is checked first: `/pstack`
     * is a prefix of `/pstack-off`, so the order is the whole correctness here.
     */
    function commandIn(text) {
      // The composer keeps a picked command as a placeholder plus the bare name,
      // so both `/pstack` and `pstack ` have to read as the same door.
      const trimmed = String(text).trim().toLowerCase()
      const isOff = trimmed === MODE_OFF_COMMAND
        || trimmed.startsWith(`/${MODE_OFF_COMMAND}`)
        || trimmed.startsWith(`${MODE_OFF_COMMAND} `)
      if (isOff) return 'off'
      const isOn = trimmed === MODE_COMMAND
        || trimmed.startsWith(`/${MODE_COMMAND}`)
        || trimmed.startsWith(`${MODE_COMMAND} `)
      return isOn ? 'on' : ''
    }

    /** Which gate the human chose. Browser-local, like the declaration itself. */
    const GATE_KEY = 'dsh-pstack:collaboration'

    function readGate() {
      try {
        const value = window.localStorage.getItem(GATE_KEY)
        return value === 'always' || value === 'per-task' ? value : 'gated'
      } catch {
        return 'gated'
      }
    }

    function writeGate(value) {
      try {
        window.localStorage.setItem(GATE_KEY, value)
      } catch {
        /* private mode: the mark falls back to gated */
      }
    }

    /** Keep confirmed state separate from older notes written by draft previews. */
    function declaredKey(props) {
      return typeof props.sessionId === 'string' && props.sessionId.trim() !== ''
        ? `dsh-pstack:confirmed:${props.sessionId}` : null
    }

    /**
     * Browser fallback for a host-confirmed skill load or exit, scoped by session.
     */
    function readRemembered(props) {
      try {
        const key = declaredKey(props)
        if (key === null) return ''
        const value = window.localStorage.getItem(key)
        return value === 'off' ? 'off' : value === 'on' ? 'on' : ''
      } catch {
        return ''
      }
    }

    function remember(props, signal) {
      try {
        const key = declaredKey(props)
        if (key !== null) window.localStorage.setItem(key, signal === 'off' ? 'off' : 'on')
      } catch {
        /* private mode, quota, no storage: the in-turn signal still works */
      }
    }

    function split(route) {
      const cut = (route ?? '').indexOf('/')
      return cut === -1 ? ['', route] : [route.slice(0, cut), route.slice(cut + 1)]
    }

    /** Rank one model by what the host can actually report about it. */
    function capabilityScore(row) {
      const context = Math.min((row.contextWindow ?? 0) / 200000, 3)
      const output = Math.min((row.maxTokens ?? 0) / 32000, 1.5)
      const efforts = row.efforts ?? []
      const depth = efforts.includes('max') ? 3
        : efforts.includes('xhigh') ? 2.2
          : efforts.includes('high') ? 1.4
            : efforts.length > 1 ? 0.6 : 0
      return context + output + depth
    }

    /**
     * A division of labour from measured capability, not from model names.
     *
     * The host reports context window, per-request output cap and the reasoning
     * tiers an adapter accepts; it does not report price. So "cheap" here means
     * "least capable that can still finish", which is a proxy.
     */
    function planFromCapability(rows, clis) {
      const usable = rows.filter((row) => row.error === undefined && row.route !== undefined)
      if (usable.length === 0) return null
      // Adapters report the same window and output cap for a whole family, so the
      // score ties constantly; inside a tie the name is the only remaining signal
      // for which sibling is the stronger one, and the route keeps it stable.
      const tieBreak = (row) => (/pro|max|opus|sol|ultra|thinking/i.test(row.route) ? 1 : 0)
      const ranked = [...usable].sort((a, b) =>
        capabilityScore(b) - capabilityScore(a) || tieBreak(b) - tieBreak(a) || a.route.localeCompare(b.route))
      const strongest = ranked[0]
      const richest = ranked.filter((row) => row.contextWindow >= (strongest.contextWindow ?? 0) * 0.5)
      const cheapest = (richest.length > 0 ? richest : ranked)[Math.max((richest.length || ranked.length) - 1, 0)]
      const otherVendor = ranked.find((row) => row.provider !== strongest.provider) ?? ranked[Math.min(1, ranked.length - 1)]
      const third = ranked.find((row) => row.provider !== strongest.provider && row.provider !== otherVendor.provider) ?? otherVendor
      const cli = clis[0] === undefined ? '' : `cli:${clis[0].id}`
      const topTwo = [strongest.route, otherVendor.route]
        .filter((route, index, all) => all.indexOf(route) === index)
        .join(',')
      return {
        models: {
          'feature-refactoring': strongest.route,
          'bug-fix': third.route,
          'perf-issue': strongest.route,
          hillclimb: cheapest.route,
          'judgment-and-prose': otherVendor.route,
        },
        pools: {
          strong: topTwo,
          // adversarial reviewers get the local CLI when one is installed
          medium: cli === '' ? third.route : cli,
          weak: cheapest.route,
        },
      }
    }

    const MODEL_NAME_CSS = `
      @keyframes pstack-model-name-scroll {
        0%, 15% { transform: translateX(0); }
        85%, 100% { transform: translateX(var(--pstack-name-offset)); }
      }
      .pstack-model-name-scroll { animation: pstack-model-name-scroll var(--pstack-name-duration) linear infinite alternate; }
      .pstack-model-name:hover .pstack-model-name-scroll { animation-play-state: paused; }
      @media (prefers-reduced-motion: reduce) { .pstack-model-name-scroll { animation: none; } }
    `

    function ModelName({ label, route }) {
      const [node, setNode] = React.useState(null)
      const [distance, setDistance] = React.useState(0)
      React.useEffect(() => {
        if (!node) return
        let alive = true
        const measure = () => { if (alive) setDistance(Math.max(0, node.firstElementChild.scrollWidth - node.clientWidth)) }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(node)
        observer.observe(node.firstElementChild)
        document.fonts?.ready.then(measure)
        return () => { alive = false; observer.disconnect() }
      }, [node, label])
      return h('span', { ref: setNode, className: 'pstack-model-name', title: route,
        style: { flex: 1, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' } },
      h('span', { className: distance > 0 ? 'pstack-model-name-scroll' : undefined,
        style: { display: 'inline-block', '--pstack-name-offset': `-${distance}px`, '--pstack-name-duration': `${Math.max(4, distance / 24)}s` } }, label))
    }

    const SETTINGS_DRAFT_KEY = 'dsh-pstack:settings-draft:v1'
    const settingsDraft = config => ({
      autoAuthorizeModels: config?.autoAuthorizeModels !== false,
      verificationTimeoutSeconds: config?.verificationTimeoutSeconds ?? 600,
      models: { ...(config?.models ?? {}) }, pools: { ...(config?.pools ?? {}) },
      efforts: { ...(config?.efforts ?? {}) }, cliPaths: { ...(config?.cliPaths ?? {}) },
      verificationCli: config?.verificationCli ?? '', extraClis: config?.extraClis ?? '',
      collaboration: config?.collaboration ?? 'gated', humanConfirmation: config?.humanConfirmation === true,
      discussionAgents: config?.discussionAgents ?? 3,
    })

    function SettingsCard(props) {
      const view = props?.view === 'summary' ? 'summary' : 'page'
      const [state, setState] = React.useState({ status: 'loading' })
      const [draft, setDraft] = React.useState({ models: {}, pools: {}, efforts: {}, cliPaths: {}, verificationCli: '', extraClis: '', collaboration: 'gated', humanConfirmation: false, discussionAgents: 3 })
      const [effortCache, setEffortCache] = React.useState({})
      const [save, setSave] = React.useState('idle')
      const [adding, setAdding] = React.useState({ id: '', path: '' })
      const [cliChecks, setCliChecks] = React.useState({})
      const [cliProbe] = React.useState({ requests: new Map() })
      React.useEffect(() => () => {
        for (const controller of cliProbe.requests.values()) controller.abort()
        cliProbe.requests.clear()
      }, [])
      const [picker, setPicker] = React.useState({})
      const [suggesting, setSuggesting] = React.useState(false)
      const [poolDialog, setPoolDialog] = React.useState(null)
      const [health, setHealth] = React.useState({ key: '', checking: false, result: null, error: '' })
      const [baseline, setBaseline] = React.useState(null)
      const [reload, setReload] = React.useState(0)
      const [recovery, setRecovery] = React.useState('')
      const [pending] = React.useState(() => ({ saving: false }))
      const dirty = baseline !== null && JSON.stringify(draft) !== JSON.stringify(baseline.draft)

      React.useEffect(() => {
        if (view === 'summary' || state.status !== 'ready' || baseline === null) return
        try {
          if (dirty) window.localStorage.setItem(SETTINGS_DRAFT_KEY, JSON.stringify({ draft, baseline }))
          else window.localStorage.removeItem(SETTINGS_DRAFT_KEY)
        } catch { /* browser storage may be disabled; the in-memory draft remains */ }
        if (!dirty) return
        const leave = event => { event.preventDefault(); event.returnValue = '' }
        window.addEventListener?.('beforeunload', leave)
        return () => window.removeEventListener?.('beforeunload', leave)
      }, [view, state.status, draft, baseline, dirty])

      React.useEffect(() => {
        let alive = true
        // Two mounts exist on the host; the shell only forwards some prefixes, so
        // try the api-prefixed one and fall back to the bare one. A timeout turns
        // a hung request into a visible error instead of a card stuck on 读取中.
        const load = async () => {
          const attempts = [ROUTE, '/dsh-pstack/config']
          let lastError
          for (const url of attempts) {
            try {
              const response = await fetch(url, {
                credentials: 'same-origin',
                signal: AbortSignal.timeout(6000),
              })
              if (!response.ok) {
                lastError = new Error(`${url} → HTTP ${response.status}`)
                continue
              }
              return await response.json()
            } catch (error) {
              lastError = new Error(`${url} → ${error?.message ?? error}`)
            }
          }
          throw lastError ?? new Error('unreachable')
        }
        load()
          .then((data) => {
            if (!alive) return
            setState({ status: 'ready', ...data })
            writeGate(data.config?.collaboration ?? 'gated')
            const initial = settingsDraft(data.config)
            let restored
            try { restored = JSON.parse(window.localStorage.getItem(SETTINGS_DRAFT_KEY)) } catch { /* no draft */ }
            if (view !== 'summary' && restored?.draft && restored.baseline?.revision && restored.baseline?.draft) {
              setDraft(settingsDraft(restored.draft))
              setBaseline(restored.baseline)
              setRecovery(restored.baseline.revision === data.revision ? '已恢复未保存的草稿。' : '已恢复草稿；服务器设置已变化，保存将被阻止。请先核对并重新读取。')
            } else {
              setDraft(initial)
              setBaseline({ draft: initial, revision: data.revision })
              setRecovery('')
            }
          })
          .catch((error) => alive && setState({ status: 'error', error: String(error) }))
        return () => { alive = false }
      }, [reload])

      if (view === 'summary') {
        const mapped = Object.entries(draft.models).filter(([, value]) => value && value !== 'inherit')
        return h('span', { style: S.muted }, mapped.length === 0
          ? '跟随会话模型'
          : `已配置 ${mapped.length} 个角色`)
      }
      if (state.status === 'loading') return h('div', { style: S.muted }, '读取中…')
      if (state.status === 'error') return h('div', { style: { ...S.muted, color: 'var(--dsw-alias-state-error-primary)' } }, state.error)

      const catalogue = Array.isArray(state.catalogue) ? state.catalogue : []
      const discoveryErrors = state.discoveryErrors ?? []
      const annotations = state.annotations ?? {}
      const names = new Map()
      const namedRoutes = [
        ...(state.routes ?? []), ...catalogue.flatMap(entry => entry.models.map(model => `${entry.provider}/${model}`)),
        ...Object.values(draft.models), ...Object.values(state.config?.additionalModels ?? {}), ...Object.values(draft.pools),
      ]
      for (const value of namedRoutes) {
        for (const part of String(value).split(',')) {
          const route = part.trim().split('@')[0]
          if (route.startsWith('cli:') || !route.includes('/')) continue
          const model = route.slice(route.indexOf('/') + 1)
          if (!names.has(model)) names.set(model, new Set())
          names.get(model).add(route)
        }
      }
      const modelLabel = route => {
        if (route.startsWith('cli:') || !route.includes('/')) return route
        const model = route.slice(route.indexOf('/') + 1)
        return names.get(model)?.size > 1 ? route : model
      }
      const providers = catalogue.length > 0
        ? catalogue.map((entry) => entry.provider).sort()
        : [...new Set((state.routes ?? []).map((route) => split(route)[0]))].sort()
      const modelsOf = (provider) => {
        const hit = catalogue.find((entry) => entry.provider === provider)
        const models = hit === undefined
          ? (state.routes ?? []).filter((route) => split(route)[0] === provider).map((route) => split(route)[1])
          : hit.models
        return models
      }

      const effortsFor = (route) => {
        if (route === null || route === '') return []
        const annotated = annotations[route]?.efforts
        if (Array.isArray(annotated) && annotated.length > 0) return annotated
        if (effortCache[route] !== undefined) return effortCache[route]
        setEffortCache((cache) => ({ ...cache, [route]: [] }))
        fetch(`${BASE}/efforts?route=${encodeURIComponent(route)}`, { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((data) => setEffortCache((cache) => ({ ...cache, [route]: data.efforts ?? [] })))
          .catch(() => setEffortCache((cache) => ({ ...cache, [route]: [] })))
        return []
      }

      const setRole = (role, provider, model) => {
        const value = provider === '' || model === '' ? 'inherit' : `${provider}/${model}`
        setDraft({ ...draft, models: { ...draft.models, [role]: value } })
      }

      const cliLines = draft.extraClis.split('\n').map((line) => line.trim()).filter(Boolean)
      const extraIds = new Set(cliLines.map(line => line.split('=')[0]))
      const candidates = new Map((state.acp ?? []).filter(cli => cli.source !== 'extra' || extraIds.has(cli.id)).map(cli => [cli.id, cli]))
      for (const line of cliLines) {
        const [id, ...path] = line.split('=')
        candidates.set(id, { ...candidates.get(id), id, path: path.join('='), source: 'extra' })
      }
      const cliStatus = cli => {
        const path = draft.cliPaths?.[cli.id]?.trim() || cli.path
        const check = cliChecks[cli.id]?.path === path ? cliChecks[cli.id] : null
        const initial = (state.acp ?? []).find(item => item.id === cli.id && item.path === path)
        const available = check ? check.status === 'ready' && check.available : initial?.available === true
        return { ...cli, path, available, checking: check?.status === 'checking',
          checked: !!check || initial?.checked === true, reviewSupported: check?.reviewSupported ?? cli.reviewSupported ?? cli.id === 'codex' }
      }
      const allClis = [...candidates.values()].map(cliStatus)
      const visibleClis = allClis.filter(cli => !extraIds.has(cli.id))
      const checkCli = async (id, path) => {
        cliProbe.requests.get(id)?.abort()
        const controller = new AbortController()
        cliProbe.requests.set(id, controller)
        setCliChecks(previous => ({ ...previous, [id]: { path, status: 'checking' } }))
        try {
          const response = await fetch(`${BASE}/cli-check`, { method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, path }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) })
          const data = await response.json()
          if (!response.ok || data.ok !== true || data.cli?.id !== id || data.cli?.path !== path || typeof data.cli.available !== 'boolean') throw new Error('CLI check failed')
          if (!controller.signal.aborted) setCliChecks(previous => ({ ...previous, [id]: { ...data.cli, status: 'ready' } }))
        } catch {
          if (!controller.signal.aborted) setCliChecks(previous => ({ ...previous, [id]: { path, status: 'error', available: false } }))
        } finally {
          if (cliProbe.requests.get(id) === controller) cliProbe.requests.delete(id)
        }
      }
      const healthInput = { models: draft.models, pools: draft.pools, efforts: draft.efforts,
        cliPaths: draft.cliPaths, verificationCli: draft.verificationCli, extraClis: draft.extraClis }
      const healthKey = JSON.stringify(healthInput)
      const healthResult = health.key === healthKey ? health.result : null
      const healthError = health.key === healthKey ? health.error : ''
      const checkHealth = async () => {
        if (health.checking) return
        setHealth({ key: healthKey, checking: true, result: null, error: '' })
        try {
          const response = await fetch(`${BASE}/health`, { method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' }, body: healthKey, signal: AbortSignal.timeout(20000) })
          const data = await response.json()
          if (!response.ok || data.ok !== true || typeof data.available !== 'boolean') throw new Error('检查失败，请重试')
          setHealth({ key: healthKey, checking: false, result: data, error: '' })
        } catch { setHealth({ key: healthKey, checking: false, result: null, error: '检查失败，请重试' }) }
      }

      const commit = async () => {
        if (pending.saving || !dirty) return
        pending.saving = true
        setSave('saving')
        const submitted = { ...draft, extraClis: cliLines.join('\n') }
        try {
        const response = await fetch(ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...submitted, revision: baseline.revision }),
          signal: AbortSignal.timeout(15000),
        })
        const data = await response.json()
        if (!response.ok || data.ok !== true || !data.revision) throw new Error(data.reason ?? '保存未确认；草稿已保留，请核对服务器设置。')
        writeGate(submitted.collaboration)
        setBaseline({ draft: submitted, revision: data.revision })
        setRecovery(data.authorization?.issues?.length ? `设置已保存；${data.authorization.issues.join('；')}` : '')
        setSave('saved')
        } catch (error) { setSave(`error:${String(error.message ?? error)}`) }
        finally { pending.saving = false }
      }

      // Pool columns share the form grid and one inline picker.
      const poolColumn = ({ key, label }) => {
        const parts = String(draft.pools?.[key] ?? '')
          .split(',').map((part) => part.trim()).filter(Boolean)
        const remove = (entry) => {
          setDraft({ ...draft, pools: { ...draft.pools, [key]: parts.filter((part) => part !== entry).join(',') } })
        }
        return h('div', {
          key: `${key}-column`,
          className: 'pstack-pool',
        },
        h('div', null,
          h('div', { style: { fontWeight: 600, fontSize: 13 } }, label),
        ),
        parts.length === 0
          ? h('div', { style: { ...S.muted, fontSize: 13, padding: '4px 0' } }, '跟随会话')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            ...parts.map((entry) => {
              const at = entry.indexOf('@')
              const route = at === -1 ? entry : entry.slice(0, at)
              const effort = at === -1 ? '' : entry.slice(at + 1)
              // Keep model names and removal controls aligned with the selectors.
              return h('div', {
                key: entry,
                style: {
                  display: 'flex', alignItems: 'stretch', height: 32, overflow: 'hidden', minWidth: 0,
                  borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2)',
                  border: '1px solid var(--dsw-alias-border-l1)', boxSizing: 'border-box',
                },
              },
              h('span', {
                style: {
                  flex: 1, display: 'flex', alignItems: 'center', gap: 6, minWidth: 0,
                  padding: '0 8px 0 10px', fontSize: 13,
                },
              },
              h(ModelName, { label: modelLabel(route), route }),
              effort === '' ? null : h('span', { style: { ...S.muted, fontSize: 12, flexShrink: 0 } }, effort),
              ),
              h('button', {
                type: 'button',
                title: '从该池移除',
                style: {
                  border: 0, cursor: 'pointer', font: 'inherit', fontSize: 13, whiteSpace: 'nowrap',
                  padding: '0 10px', flexShrink: 0, color: 'var(--dsw-alias-label-secondary)',
                  background: 'transparent',
                },
                onClick: () => remove(entry),
              }, '移除'),
              )
            }),
          ),
        h('button', {
          type: 'button',
          style: { ...S.ghost, height: 32, marginTop: 'auto' },
          onClick: () => setPoolDialog({ key, label }),
        }, '添加模型'),
        )
      }

      const poolDialogView = poolDialog === null ? null : h('div', {
        key: 'pool-dialog',
        style: {
          gridColumn: '1 / -1', minWidth: 0,
        },
        role: 'group', 'aria-label': `添加${poolDialog.label}池模型`,
      },
      h('div', {
        style: {
          minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10,
          background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)',
          borderRadius: 12, padding: 16, color: 'var(--dsw-alias-label-primary)',
        },
        onClick: (event) => event.stopPropagation(),
      },
      h('div', { style: { fontWeight: 600 } }, `向「${poolDialog.label}池」添加模型`),
      h('select', {
        style: { ...S.field },
        'aria-label': '模型池厂商', value: (picker[poolDialog.key] ?? {}).provider ?? '',
        onChange: (event) => {
          const provider = event.target.value
          setPicker({
            ...picker,
            [poolDialog.key]: provider.startsWith('cli:') ? { provider, model: '' } : { provider, model: modelsOf(provider)[0] ?? '' },
          })
        },
      }, [
        h('option', { key: '', value: '' }, '选择厂商'),
        ...providers.map((p) => h('option', { key: p, value: p }, p)),
        ...visibleClis.length === 0
          ? []
          : [h('optgroup', { key: 'cli', label: '本地 CLI' },
            visibleClis.map((cli) => h('option', { key: `cli:${cli.id}`, value: `cli:${cli.id}` }, cli.id)))],
      ]),
      h('select', {
        style: { ...S.field },
        'aria-label': '模型池模型', value: (picker[poolDialog.key] ?? {}).model ?? '',
        disabled: ((picker[poolDialog.key] ?? {}).provider ?? '') === '' || ((picker[poolDialog.key] ?? {}).provider ?? '').startsWith('cli:'),
        onChange: (event) => setPicker({ ...picker, [poolDialog.key]: { ...(picker[poolDialog.key] ?? {}), model: event.target.value } }),
      }, ((picker[poolDialog.key] ?? {}).provider ?? '') === ''
        ? [h('option', { key: '', value: '' }, '选择模型')]
        : ((picker[poolDialog.key] ?? {}).provider ?? '').startsWith('cli:')
          ? [h('option', { key: '', value: '' }, '由 CLI 决定')]
          : modelsOf((picker[poolDialog.key] ?? {}).provider).map((m) => h('option', { key: m, value: m }, m))),
      h('select', {
        style: { ...S.field },
        'aria-label': '模型池推理等级', value: (picker[poolDialog.key] ?? {}).effort ?? '',
        disabled: ((picker[poolDialog.key] ?? {}).provider ?? '') === ''
          || ((picker[poolDialog.key] ?? {}).provider ?? '').startsWith('cli:'),
        onChange: (event) => setPicker({
          ...picker,
          [poolDialog.key]: { ...(picker[poolDialog.key] ?? {}), effort: event.target.value },
        }),
      }, [
        h('option', { key: '', value: '' }, '推理强度：默认'),
        ...effortsFor(
          ((picker[poolDialog.key] ?? {}).provider ?? '') === ''
            || ((picker[poolDialog.key] ?? {}).provider ?? '').startsWith('cli:')
            ? null
            : `${(picker[poolDialog.key] ?? {}).provider}/${(picker[poolDialog.key] ?? {}).model ?? ''}`,
        ).map((id) => h('option', { key: id, value: id }, id)),
      ]),
      h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
        h('button', { type: 'button', style: S.ghost, onClick: () => setPoolDialog(null) }, '取消'),
        h('button', {
          type: 'button',
          style: S.primary,
          onClick: () => {
            const picked = picker[poolDialog.key] ?? {}
            const base = (picked.provider ?? '').startsWith('cli:')
              ? picked.provider
              : picked.provider === undefined || picked.model === undefined || picked.provider === '' || picked.model === ''
                ? ''
                : `${picked.provider}/${picked.model}`
            if (base === '') return
            const route = (picked.effort ?? '') === '' ? base : `${base}@${picked.effort}`
            const parts = String(draft.pools?.[poolDialog.key] ?? '')
              .split(',').map((part) => part.trim()).filter(Boolean)
            if (!parts.includes(route)) {
              setDraft({ ...draft, pools: { ...draft.pools, [poolDialog.key]: [...parts, route].join(',') } })
            }
            setPoolDialog(null)
          },
        }, '添加'),
      ),
      ))

      const roleRows = ROLES.filter((role) => role.shape === 'single').map(({ key: role, label: name, hint: why }) => {
        const current = draft.models[role] ?? 'inherit'
        const isCli = current.startsWith('cli:')
        const [provider, model] = current === 'inherit' ? ['', ''] : isCli ? [current, ''] : split(current)
        return h('div', { key: role, className: 'pstack-role-row' },
          h('div', { key: `${role}-label`, style: S.name, title: why }, name),
          h('select', {
            key: `${role}-provider`, 'aria-label': `${name}厂商`,
            style: { ...S.field, ...S.provider },
            value: provider,
            onChange: (event) => {
              const next = event.target.value
              if (next.startsWith('cli:')) {
                setDraft({ ...draft, models: { ...draft.models, [role]: next } })
                return
              }
              setRole(role, next, modelsOf(next)[0] ?? '')
            },
          }, [
            h('option', { key: '', value: '' }, '跟随会话'),
            ...providers.map((p) => h('option', { key: p, value: p }, p)),
            ...visibleClis.length === 0
              ? []
              : [h('optgroup', { key: 'cli', label: '本地 CLI' },
                visibleClis.map((cli) => h('option', { key: `cli:${cli.id}`, value: `cli:${cli.id}` }, cli.id)))],
          ]),
          h('select', {
            key: `${role}-model`, 'aria-label': `${name}模型`,
            style: { ...S.field, ...S.model },
            value: model,
            disabled: provider === '' || isCli,
            onChange: (event) => setRole(role, provider, event.target.value),
          }, provider === '' || isCli
            ? [h('option', { key: '', value: '' }, '—')]
            : modelsOf(provider).map((m) => h('option', { key: m, value: m }, m))),
          h('select', {
            key: `${role}-effort`, 'aria-label': `${name}推理等级`,
            style: { ...S.field, ...S.effort },
            value: draft.efforts?.[role] ?? '',
            disabled: provider === '' || isCli,
            title: '推理等级',
            onChange: (event) => setDraft({ ...draft, efforts: { ...draft.efforts, [role]: event.target.value } }),
          }, [
            h('option', { key: '', value: '' }, provider === '' || isCli ? '—' : '默认等级'),
            ...(provider === '' || isCli ? [] : effortsFor(`${provider}/${model}`).map((id) => h('option', { key: id, value: id }, id))),
          ]),
        )
      })

      return h('div', { className: 'pstack-settings' }, h('style', null, SETTINGS_CSS), h('div', { className: 'pstack-settings-grid', style: S.grid },
        h('style', null, MODEL_NAME_CSS),
        h('div', { style: { ...S.sectionTitle, gridColumn: '1 / -1', display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
          h('span', null, '模型分工'),
          h('button', {
            type: 'button',
            style: { ...S.ghost, height: 32, padding: '0 12px', fontSize: 13, textTransform: 'none', letterSpacing: 0 },
            title: '按模型名推断一次分工，填进表单但不保存',
            disabled: suggesting,
            onClick: async () => {
              setSuggesting(true)
              try {
                const response = await fetch(`${BASE}/models`, { credentials: 'same-origin', signal: AbortSignal.timeout(15000) })
                const data = await response.json()
                const plan = planFromCapability(data.models ?? [], visibleClis)
                if (plan === null) return
                setDraft({
                  ...draft,
                  models: { ...draft.models, ...plan.models },
                  pools: { ...draft.pools, ...plan.pools },
                })
              } catch (error) {
                setSave(`error:评估失败 ${String(error?.message ?? error)}`)
              } finally {
                setSuggesting(false)
              }
            },
          }, suggesting ? '评估中…' : '推荐'),
        ),
        discoveryErrors.length === 0
          ? null
          : h('div', { style: { gridColumn: '1 / -1', color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 } },
            `发现失败：${discoveryErrors.map((e) => `${e.provider}（${e.message}）`).join('；')}`),
        h('div', { className: 'pstack-role-row pstack-role-head', style: S.muted },
          h('span', { style: S.name }, '角色'), h('span', { style: S.provider }, '厂商'),
          h('span', { style: S.model }, '模型'), h('span', { style: S.effort }, '推理等级')),
        ...roleRows,
        h('div', { style: S.divider }),
        h('div', { style: S.sectionTitle }, '多模型池'),
        h('div', { style: { ...S.intro, marginBottom: 0 } },
          '未添加模型时跟随会话。'),
        h('div', { className: 'pstack-pools' },
          ...POOLS.map(poolColumn),
        ),
        poolDialogView,

        h('div', { style: S.divider }),
        h('div', { style: S.sectionTitle }, '多 Agent 协作'),
        h('label', { title: '同步到 DSH 宿主设置，对所有会话生效。关闭后停止自动同步，不撤销已保存的授权。', style: { gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', { type: 'checkbox', 'aria-label': '自动授权子模型', checked: draft.autoAuthorizeModels !== false,
            onChange: event => setDraft({ ...draft, autoAuthorizeModels: event.target.checked }) }), '自动开启子代理选模并授权配置模型',
          h('span', { style: S.muted }, '对所有会话生效')),
        h('div', { className: 'pstack-setting-label', style: S.name }, '每阶段人数上限'),
        h('select', { style: { ...S.field, ...S.wide }, 'aria-label': '每阶段人数上限', value: draft.discussionAgents,
          onChange: event => setDraft({ ...draft, discussionAgents: Number(event.target.value) }) },
          ...[1, 2, 3, 4, 5].map(count => h('option', { key: count, value: count }, `${count} 个${count === 3 ? '（默认）' : ''}`))),
        h('label', { style: { gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', { type: 'checkbox', 'aria-label': '选定方案后继续', checked: draft.humanConfirmation,
            onChange: event => setDraft({ ...draft, humanConfirmation: event.target.checked }) }), '选定方案后继续'),
        h('div', { className: 'pstack-setting-label', style: S.name }, h('span', { style: S.muted }, '启用方式')),
        h('select', {
          style: { ...S.field, ...S.wide },
          'aria-label': '启用方式', value: draft.collaboration ?? 'gated',
          onChange: (event) => setDraft({ ...draft, collaboration: event.target.value }),
        }, [
          h('option', { key: 'gated', value: 'gated' }, '/pstack 后持续启用'),
          h('option', { key: 'per-task', value: 'per-task' }, '仅当前任务'),
          h('option', { key: 'always', value: 'always' }, '始终启用'),
        ]),


        h('div', { style: S.divider }),
        h('div', { style: S.sectionTitle }, '独立评审'),
        h('div', { className: 'pstack-setting-label', style: S.name }, '评审 CLI'),
        h('select', {
          style: { ...S.field, ...S.wide }, 'aria-label': '评审 CLI',
          value: draft.verificationCli ?? '',
          onChange: (event) => setDraft({ ...draft, verificationCli: event.target.value }),
        }, [
          h('option', { key: '', value: '' }, '不启用'),
          ...allClis.map(cli => h('option', { key: cli.id, value: cli.id, disabled: !cli.available || !cli.reviewSupported },
            `${cli.id}（${cli.checking ? '检查中' : !cli.available ? cli.checked ? '不可用' : '待检查' : cli.reviewSupported ? '只读独立评审' : '暂不支持独立评审'}）`)),
          ...(draft.verificationCli && !candidates.has(draft.verificationCli)
            ? [h('option', { key: draft.verificationCli, value: draft.verificationCli, disabled: true }, `${draft.verificationCli}（不可用）`)] : []),
        ]),

        h('div', { className: 'pstack-setting-label', style: S.name }, '评审超时（秒）'),
        h('input', { type: 'number', min: 30, max: 1800, step: 30, 'aria-label': '评审超时秒数', style: { ...S.field, ...S.wide },
          value: draft.verificationTimeoutSeconds ?? 600, onChange: event => setDraft({ ...draft, verificationTimeoutSeconds: Number(event.target.value) }) }),
        h('details', { style: { gridColumn: '1 / -1' } },
          h('summary', null, '本地 CLI 路径'),
          h('div', { className: 'pstack-settings-grid', style: S.grid },
        ...visibleClis.flatMap((cli) => [
          h('div', { key: `${cli.id}-name`, className: 'pstack-setting-label', style: S.cliName },
            h('span', { style: S.dot(cli.available), title: cli.checking ? '检查中' : cli.available ? '可用' : '待检查或不可用', 'aria-label': `${cli.id}${cli.checking ? '检查中' : cli.available ? '可用' : '不可用'}` }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, cli.id),
            h('span', { style: S.badge }, ({ acp: 'ACP', extra: '自定义', scan: '扫描' })[cli.source] ?? cli.source),
          ),
          cli.source === 'scan'
            ? h('div', { key: `${cli.id}-path`, className: 'pstack-setting-label', style: { ...S.cliPath, ...S.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, cli.path)
            : h('input', {
              key: `${cli.id}-input`, 'aria-label': `${cli.id}路径`,
              style: { ...S.field, ...S.cliPath },
              placeholder: cli.available ? (cli.path ?? '') : '可执行文件绝对路径',
              value: draft.cliPaths?.[cli.id] ?? '',
              onChange: (event) => setDraft({ ...draft, cliPaths: { ...draft.cliPaths, [cli.id]: event.target.value } }),
            }),
          h('div', { key: `${cli.id}-action`, style: S.cliAction }, h('button', {
            type: 'button', style: S.ghost, disabled: cli.checking, 'aria-label': `检查 ${cli.id}`,
            onClick: () => checkCli(cli.id, cli.path),
          }, cli.checking ? '检查中…' : '检查')),
        ]),
        ...cliLines.flatMap(line => {
          const id = line.split('=')[0], cli = allClis.find(item => item.id === id)
          return [
            h('div', { key: `${id}-extra-name`, className: 'pstack-setting-label', style: S.cliName },
              h('span', { style: S.dot(cli.available), 'aria-label': `${id}${cli.checking ? '检查中' : cli.available ? '可用' : '不可用'}` }),
              h('span', { style: S.badge }, '自定义'), h('span', null, id)),
            h('div', { key: `${id}-extra-path`, className: 'pstack-setting-label', style: { ...S.cliPath, ...S.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, cli.path),
            h('div', { key: `${id}-extra-action`, style: { ...S.cliAction, display: 'flex', gap: 8 } },
              h('button', { type: 'button', style: S.ghost, disabled: cli.checking, 'aria-label': `检查 ${id}`,
                onClick: () => checkCli(id, cli.path) }, cli.checking ? '检查中…' : '检查'),
              h('button', { type: 'button', style: S.ghost, 'aria-label': `移除 ${id}`, onClick: () => {
                cliProbe.requests.get(id)?.abort()
                setDraft(previous => ({ ...previous, extraClis: previous.extraClis.split('\n').filter(item => item.split('=')[0] !== id).join('\n'),
                  cliPaths: { ...previous.cliPaths, [id]: '' }, verificationCli: previous.verificationCli === id ? '' : previous.verificationCli }))
              } }, '移除')),
          ]
        }),
        h('input', {
          style: { ...S.field, ...S.addName },
          placeholder: 'CLI 名称', 'aria-label': 'CLI 名称',
          value: adding.id,
          onChange: (event) => setAdding({ ...adding, id: event.target.value }),
        }),
        h('input', {
          style: { ...S.field, ...S.addPath },
          placeholder: '可执行文件绝对路径', 'aria-label': 'CLI 路径',
          value: adding.path,
          onChange: (event) => setAdding({ ...adding, path: event.target.value }),
        }),
        h('div', { style: S.cliAction },
          h('button', {
            type: 'button',
            style: S.ghost,
            onClick: () => {
              const id = adding.id.trim()
              const path = adding.path.trim()
              if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || path === '') return
              setDraft(previous => ({ ...previous, extraClis: [...previous.extraClis.split('\n').filter(line => line.trim() && line.split('=')[0] !== id), `${id}=${path}`].join('\n'),
                cliPaths: { ...previous.cliPaths, [id]: path } }))
              setAdding({ id: '', path: '' })
              checkCli(id, path)
            },
          }, '添加'),
        ),
        )),
        h('div', { style: S.actions },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginRight: 'auto' } },
          h('button', { type: 'button', style: S.ghost, disabled: health.checking, onClick: checkHealth,
            title: '检查当前选择，会消耗少量模型 Token。' }, health.checking ? '检查中…' : '健康度检查'),
          healthResult || healthError ? h('span', { role: 'status', style: { fontSize: 13, overflowWrap: 'anywhere',
            color: healthResult?.available ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)' } }, healthError || healthResult.message) : null),

          h('span', { style: { ...S.muted, flexBasis: '100%', order: 3 } }, '健康检查会消耗少量模型 Token。'),
          save === 'saved' && !dirty
            ? h('div', { style: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 12 } }, '已保存')
            : null,
          save.startsWith('error:')
            ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 } }, save.slice(6))
            : null,
          recovery ? h('div', { role: 'status', style: S.muted }, recovery) : null,
          dirty ? h('span', { style: S.muted }, '有未保存的修改') : null,
          h('button', { type: 'button', style: S.ghost, disabled: save === 'saving', onClick: () => {
            if (dirty && !window.confirm('放弃未保存的草稿并重新读取设置？')) return
            try { window.localStorage.removeItem(SETTINGS_DRAFT_KEY) } catch { /* unavailable storage */ }
            setState({ status: 'loading' }); setSave('idle'); setReload(value => value + 1)
          } }, '重新读取'),
          h('button', {
            type: 'button',
            style: { ...S.primary, height: 36 },
            onClick: commit,
            disabled: save === 'saving' || !dirty || !baseline?.revision,
          }, save === 'saving' ? '保存中…' : '保存设置'),
        ),
      ))
    }

    const BUSY = /^(running|waiting|streaming|thinking|busy|working)$/i

    /** Subscribe in a stable order, including while the mark is hidden. */
    function useBusy(props) {
      const session = props.useSession?.(state => state)
      const row = props.useSessions?.(state => state?.byId?.[props.sessionId])
      const status = props.useSessionStatus?.(state => typeof state?.get === 'function' ? state.get(props.sessionId) : state)
      const busy = value => {
        if (value?.running === true) return true
        const phase = typeof value === 'string' ? value : value?.status ?? value?.state ?? value?.activity ?? value?.phase ?? value?.statusKind
        if (phase === true) return true
        if (typeof phase === 'string') return BUSY.test(phase)
        const inner = phase?.status ?? phase?.phase ?? phase?.state ?? phase?.kind
        return typeof inner === 'string' && BUSY.test(inner)
      }
      return [session, row, status].some(busy)
    }

    /** The host's own answer, cached briefly. Undefined means "not asked yet". */
    const HOST_MODE = { value: undefined, execution: null, at: 0, session: '' }

    function readHostMode(props) {
      const session = props.sessionId ?? ''
      if (!session) return undefined
      if (HOST_MODE.session === session && Date.now() - HOST_MODE.at < 4000) return HOST_MODE.value
      return undefined
    }

    function useHostMode(props, typed) {
      // Poll after dispatch too: the input snapshot can clear before the command
      // finishes, and command completion need not change any slot props.
      const [hostAnswer, setHostAnswer] = React.useState({ session: props.sessionId, mode: readHostMode(props),
        execution: HOST_MODE.session === props.sessionId ? HOST_MODE.execution : null })
      const hostMode = hostAnswer.session === props.sessionId ? hostAnswer.mode : ''
      React.useEffect(() => {
        let alive = true
        let timer
        const session = props.sessionId ?? ''
        if (!session) return
        const poll = () => fetch(`${BASE}/mode?session=${encodeURIComponent(session)}`, { credentials: 'same-origin', signal: AbortSignal.timeout(4000) })
          .then((response) => response.json())
          .then((data) => {
            if (!alive) return
            HOST_MODE.value = data?.mode === 'on' || data?.mode === 'off' ? data.mode : ''
            HOST_MODE.at = Date.now()
            HOST_MODE.session = session
            HOST_MODE.execution = data?.execution ?? null
            setHostAnswer({ session: props.sessionId, mode: HOST_MODE.value, execution: HOST_MODE.execution })
            if (HOST_MODE.value) remember(props, HOST_MODE.value)
          })
          .catch(() => {})
          .finally(() => {
            if (alive) timer = setTimeout(poll, 1000)
          })
        poll()
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [props.sessionId, typed])

      return { mode: hostMode, execution: hostAnswer.session === props.sessionId ? hostAnswer.execution : null }
    }

    // A local model-family mark; unknown routes keep a neutral fallback. Never
    // infer execution from the configured role or load third-party logo URLs.
    function ModelLogo({ route }) {
      const mark = !route ? '…' : /^cli:/.test(route) ? 'CLI' : /(?:^|\/)(?:gpt|o\d)/i.test(route) ? 'GPT'
        : /deepseek/i.test(route) ? 'DS' : /claude/i.test(route) ? 'CL' : /gemini/i.test(route) ? 'GE' : 'AI'
      return h('span', { role: 'img', 'aria-label': route ? `${route} 模型标识` : '等待实际模型信息', title: route || '等待实际模型信息',
        style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 22, height: 22,
          flexShrink: 0, borderRadius: 6, fontSize: mark.length > 2 ? 8 : 10, fontWeight: 700,
          background: 'var(--dsw-alias-background-secondary, #333)', color: 'var(--dsw-alias-label-primary)' } }, mark)
    }

    function ModeMark(props) {
      const typed = readTyped(props)
      const { mode: hostMode, execution } = useHostMode(props, typed)
      const busy = useBusy(props)

      const gate = readGate()
      // Typing changes the mark immediately; polling confirms command completion.
      const newest = typed || hostMode || readRemembered(props)
      const active = newest === 'off'
        ? false
        : newest === 'on'
          ? true
          : gate === 'always'
      const working = busy || (execution?.participants?.length ?? 0) > 0
      const [avatarPreview, setAvatarPreview] = React.useState(null)
      const [avatarHover] = React.useState({ timer: null, node: null, inside: false })
      const hideAvatar = () => {
        clearTimeout(avatarHover.timer)
        avatarHover.timer = null
        avatarHover.node = null
        avatarHover.inside = false
        setAvatarPreview(null)
      }
      React.useEffect(() => {
        hideAvatar()
        window.addEventListener?.('blur', hideAvatar)
        window.addEventListener?.('resize', hideAvatar)
        window.addEventListener?.('scroll', hideAvatar, true)
        return () => {
          clearTimeout(avatarHover.timer)
          avatarHover.timer = null
          avatarHover.inside = false
          avatarHover.node = null
          window.removeEventListener?.('blur', hideAvatar)
          window.removeEventListener?.('resize', hideAvatar)
          window.removeEventListener?.('scroll', hideAvatar, true)
        }
      }, [active, working, props.sessionId])
      const showAvatarLater = event => {
        hideAvatar()
        if (!working || !active) return
        avatarHover.node = event.currentTarget
        avatarHover.inside = true
        avatarHover.timer = setTimeout(() => {
          avatarHover.timer = null
          const node = avatarHover.node
          if (!avatarHover.inside || !node || node.isConnected === false) return
          const rect = node.getBoundingClientRect()
          const width = window.innerWidth || 1024, height = window.innerHeight || 768
          const size = Math.max(0, Math.min(200, width - 16, height - 16))
          const left = Math.max(8, Math.min(rect.left + rect.width / 2 - size / 2, width - size - 8))
          const top = rect.top >= size + 10 ? rect.top - size - 10 : Math.max(8, Math.min(rect.bottom + 10, height - size - 8))
          setAvatarPreview({ session: props.sessionId, left, top, size })
        }, 5000)
      }
      if (!active) return null
      const preview = working && avatarPreview?.session === props.sessionId ? h('div', {
        role: 'tooltip', 'aria-label': 'pstack 动画预览',
        style: { position: 'fixed', left: avatarPreview.left, top: avatarPreview.top,
          width: avatarPreview.size, height: avatarPreview.size, padding: 8, boxSizing: 'border-box',
          zIndex: 2147483647, pointerEvents: 'none', borderRadius: 14,
          background: 'var(--dsw-alias-background-primary, #202020)',
          border: '1px solid var(--dsw-alias-border-l1, #444)', boxShadow: '0 8px 32px rgba(0,0,0,.35)' },
      }, h('img', { src: `${BASE}/avatar-original.gif`, alt: 'pstack 原图动画预览',
        style: { width: '100%', height: '100%', objectFit: 'contain', borderRadius: 0, display: 'block' } })) : null
      return h('div', {
        title: '/pstack：多模型协作',
        style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      },
      h('span', { title: '', onMouseEnter: showAvatarLater, onMouseLeave: hideAvatar,
        style: { display: 'inline-flex', width: 18, height: 18, flexShrink: 0 } }, h('img', {
        key: 'face',
        src: working ? AVATAR : AVATAR_STILL,
        alt: working ? 'pstack 任务执行中' : 'pstack 已开启',
        style: { width: 18, height: 18, borderRadius: '50%', objectFit: 'cover', display: 'block' },
      })),
      working ? '执行中' : '空闲中',
      execution?.coordinator ? h('span', { title: execution.coordinator }, `协调 · ${execution.coordinator.split('/').slice(1).join('/')}`) : null,
      ...(execution?.participants ?? []).map(agent => h('span', { key: agent.id, title: agent.route || '等待实际模型信息',
        style: { display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 } },
        h(ModelLogo, { route: agent.route }),
        `${agent.label} · ${agent.route ? agent.route.replace(/^[^/]+\//, '') : '等待模型信息'}`)),
      preview && ReactDOM?.createPortal && document.body ? ReactDOM.createPortal(preview, document.body) : preview)
    }

    const COLLAB_STATUS = {
      running: '执行中', pending: '等待启动', completed: '已完成', cancelled: '已取消',
      error: '未完成', unknown: '状态待确认', 'awaiting-summary': '等待汇总',
      interrupted: '本轮已中断', exited: '已退出',
      'not-verified': '收尾未验证',
      'awaiting-user': '等待用户选择',
    }

    const COLLAB_NODE = 'pstack-collaboration'
    let standaloneCollaboration = false

    // Project the existing tool lifecycle into a separate Chat row. No new
    // session event or model-facing message is needed to place the panel.
    const collaborationNode = {
      kind: COLLAB_NODE,
      target: 'chat',
      match: {
        'assistant/live-chunk': event => {
          const chunk = event.data.chunk
          const call = chunk.type === 'tool-call-delta' ? chunk : chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? chunk.block : null
          return call?.name === 'pstack_collaboration' ? { id: String(call.id), role: 'start', exclusive: true } : null
        },
        'tool/call': event => collaborationMatch(event, true),
        'tool/ptc-dispatch-start': event => collaborationMatch(event, false),
        'tool/ptc-dispatch': event => collaborationMatch(event, false),
        'tool/result': event => event.surfaceOp === 'append'
          ? { id: String(event.data.message.source.callId), role: 'update',
            ...(event.data.meta?.pstackCollaboration === true ? { exclusive: true } : {}) } : null,
      },
      start: (_context, { event }) => event.type === 'assistant/live-chunk' ? { phase: 'preparing' } : collaborationCall(event),
      update: (context, { event }) => {
        if (['tool/call', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(event.type)) return collaborationCall(event)
        if (!context.state?.block || event.type !== 'tool/result') return context.state
        return { ...context.state, phase: 'result',
          block: { call: { name: 'pstack_collaboration', argsRaw: context.state.block.argsRaw },
            content: event.data.message.content, isError: event.data.message.isError === true } }
      },
      buildViewNode: context => !context.start || context.state?.action !== 'start' ? null : {
        key: context.key, id: context.id, kind: COLLAB_NODE, target: 'chat',
        anchorSeq: context.state.seq, location: context.start.location,
        visibility: 'visible', groupTree: 'turn', data: context.state,
      },
    }

    function collaborationMatch(event, exclusive) {
      if (event.data.name !== 'pstack_collaboration') return null
      try {
        const args = typeof event.data.arguments === 'string' ? JSON.parse(event.data.arguments) : event.data.arguments
        return ['start', 'finish', 'cancel'].includes(args?.action)
          ? { id: String(event.data.callId ?? event.data.subCallId), role: 'start', ...(exclusive ? { exclusive: true } : {}) } : null
      } catch { return null }
    }

    function collaborationCall(event) {
      const argsRaw = typeof event.data.arguments === 'string' ? event.data.arguments : JSON.stringify(event.data.arguments)
      const finished = event.type === 'tool/ptc-dispatch'
      return { seq: event.seq, callId: String(event.data.callId ?? event.data.subCallId), action: JSON.parse(argsRaw).action,
        phase: finished ? 'result' : 'start', block: finished
          ? { call: { name: event.data.name, argsRaw }, content: event.data.content ?? [], isError: event.data.isError === true }
          : { name: event.data.name, argsRaw } }
    }

    function CollaborationNode(props) {
      return h(CollaborationPanel, { ...props, ...props.node.data })
    }

    function CollaborationTool(props) {
      let args = {}
      try { args = JSON.parse(props.block?.argsRaw ?? props.block?.call?.argsRaw ?? '{}') } catch { /* incomplete call */ }
      const unprojectedError = props.phase === 'result' && props.block?.isError && args.action !== 'start'
      return !standaloneCollaboration || unprojectedError ? h(CollaborationPanel, props) : null
    }

    function CollaborationPanel(props) {
      let args = {}
      try { args = JSON.parse(props.block?.argsRaw ?? props.block?.call?.argsRaw ?? '{}') } catch { /* incomplete call */ }
      const finish = ['finish', 'cancel'].includes(args.action)
      const groupId = props.callId
      const session = props.sessionId
      const key = `${session ?? ''}:${groupId ?? ''}`
      const [answer, setAnswer] = React.useState({ key, group: null, error: '' })
      const [choice, setChoice] = React.useState({ key, pending: false, error: '' })
      const choosing = choice.key === key && choice.pending
      const current = answer.key === key ? answer : { group: null, error: '' }
      const failed = props.phase === 'result' && props.block?.isError
      React.useEffect(() => {
        if (!session || !groupId || finish || failed || props.phase === 'preparing') return
        let alive = true
        let timer
        const controller = new AbortController()
        const poll = async () => {
          let done = false
          try {
            const response = await fetch(`${BASE}/collaboration?session=${encodeURIComponent(session)}&group=${encodeURIComponent(groupId)}`, {
              credentials: 'same-origin', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
            })
            if (!response.ok) throw new Error(response.status === 404 ? '等待协作记录，尚未读取到参与者。' : '暂时无法读取协作进度，正在重试。')
            const data = await response.json()
            if (!data.ok || data.group?.id !== groupId) throw new Error('协作记录暂不可用，正在重试。')
            if (!alive) return
            setAnswer(previous => previous.key === key && previous.group?.humanChoice && !data.group.humanChoice
              ? previous : { key, group: data.group, error: '' })
            done = ['completed', 'not-verified', 'exited', 'interrupted', 'cancelled'].includes(data.group.status)
              && !data.group.agents.some(agent => ['running', 'pending'].includes(agent.status))
          } catch (error) {
            if (alive) setAnswer(previous => ({ key, group: previous.key === key ? previous.group : null,
              error: error.name === 'AbortError' || error.name === 'TimeoutError' ? '连接超时，正在重试。' : error.message }))
          } finally {
            if (alive && !done) timer = setTimeout(poll, 1000)
          }
        }
        poll()
        return () => { alive = false; controller.abort(); clearTimeout(timer) }
      }, [session, groupId, finish, failed, props.phase])
      if (failed) return h('div', { role: 'status', style: S.muted },
        '协作面板操作未完成：', (props.block.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'))
      if (finish) return null // The original panel owns the summary, below its participants.
      const group = current.group
      const small = { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 }
      const body = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.6, margin: 0, fontSize: 13 }
      const selectProposal = async agentId => {
        if (choosing) return
        setChoice({ key, pending: true, error: '' })
        try {
          const response = await fetch(`${BASE}/collaboration/select`, { method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, group: groupId, agent: agentId }), signal: AbortSignal.timeout(10000) })
          const data = await response.json()
          if (!response.ok || !data.ok) throw new Error(data.reason ?? '选择未提交，请重试。')
          setAnswer({ key, group: data.group, error: '' })
          setChoice({ key, pending: false, error: '' })
        } catch (error) { setChoice({ key, pending: false, error: error.message }) }
      }
      return h('section', {
        'aria-label': group?.title ?? args.title ?? '多 Agent 协作',
        style: { width: '100%', minWidth: 0, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 10,
          overflow: 'hidden', color: 'var(--dsw-alias-label-primary)', margin: '10px 0' },
      },
      h('details', { open: true, 'aria-label': '多 Agent 讨论' },
      h('summary', { style: { padding: '12px 14px', cursor: 'pointer', overflowWrap: 'anywhere' } },
        h('strong', { style: { fontSize: 13 } }, `多 Agent 讨论 · ${group?.title ?? args.title ?? '并行协作'}`),
        h('span', { role: 'status', style: { ...small, float: 'right', marginLeft: 12 } }, group?.status !== 'cancelled' && group?.audit?.closeout?.verdict === 'VERIFIED_WITH_DEGRADATION'
          ? '已完成 · 编排降级' : group ? COLLAB_STATUS[group.status] ?? '状态待确认' : '正在建立面板')),
      current.error ? h('p', { role: 'status', style: { ...small, padding: '0 14px' } }, current.error) : null,
      !group || group.agents.length === 0
        ? h('p', { style: { ...small, padding: '0 14px 12px', margin: 0 } }, group?.status === 'cancelled' ? '本轮已取消，无参与者，未形成讨论结果。' : '等待 Agent 启动')
        : h('div', { role: 'group', 'aria-label': '并行参与者', tabIndex: 0,
          style: { display: 'grid', gridAutoFlow: 'column', gridAutoColumns: 'minmax(240px, 1fr)', overflowX: 'auto', alignItems: 'stretch' } },
        ...group.agents.map((agent, index) => h('article', { key: agent.id, 'aria-label': agent.name || '角色待确认',
          style: { minWidth: 0, borderTop: '1px solid var(--dsw-alias-border-l1)',
            borderLeft: index ? '1px solid var(--dsw-alias-border-l1)' : undefined, padding: 12, display: 'flex', flexDirection: 'column' } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13 } },
          h('strong', { style: { minWidth: 0, overflowWrap: 'anywhere', display: 'inline-flex', alignItems: 'center', gap: 5 } },
            agent.model ? h(ModelLogo, { route: agent.model }) : null, agent.name || '角色待确认'),
          h('span', { style: { ...small, flexShrink: 0 } }, COLLAB_STATUS[agent.status] ?? '状态待确认')),
        h('div', { style: { ...small, marginTop: 4, overflowWrap: 'anywhere' } },
          agent.model || (['running', 'pending'].includes(agent.status) ? '等待模型信息' : '宿主未提供模型信息')),
        agent.stopReason && agent.stopReason !== 'completed' ? h('p', { style: small },
          ({ aborted: '任务已取消', error: '执行失败', 'max-tokens': '输出达到上限', refusal: '任务被拒绝' })[agent.stopReason] ?? '执行未正常完成') : null,
        agent.label ? h('p', { style: small }, agent.label) : null,
        agent.progress ? h('div', { style: { marginTop: 12 } },
          h('div', { style: small }, '公开进展'),
          h('p', { style: { ...body, maxHeight: 220, overflowY: 'auto' } }, agent.progress)) : null,
        agent.activity.length ? h('details', { style: { ...small, marginTop: 12 } },
          h('summary', { style: { cursor: 'pointer' } }, '工具活动'),
          ...agent.activity.map(item => h('div', { key: item.id, style: { paddingTop: 4 } },
            `${item.name} · ${COLLAB_STATUS[item.status] ?? item.status}`))) : null,
        agent.conclusion ? h('div', { style: { marginTop: 12 } },
          h('div', { style: small }, agent.status === 'completed' ? '结论' : '已返回的部分结果'),
          h('p', { style: { ...body, maxHeight: 280, overflowY: 'auto' } }, agent.conclusion)) : null,
        group.humanConfirmation && group.status === 'awaiting-user' ? h('div', { style: { marginTop: 'auto', paddingTop: 14 } }, h('button', {
          type: 'button', style: { ...S.primary, width: '100%' },
          disabled: choosing || !group.choiceAvailable || agent.status !== 'completed' || !agent.conclusion,
          onClick: () => selectProposal(agent.id),
        }, choosing ? '提交选择中…' : '我更倾向这个方案')) : null,
        group.selected.includes(agent.id) ? h('div', { style: { ...small, marginTop: 10, color: 'var(--dsw-alias-brand-primary)' } },
          group.humanChoice === agent.id ? '用户已选择此方案' : '主 Agent 已选用') : null)))),
      h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1)', padding: '12px 14px' } },
        h('strong', { style: { fontSize: 13 } }, '主 Agent 汇总'),
        group?.status === 'awaiting-user' ? h('p', { role: 'status', style: { ...body, marginTop: 8 } },
          group.choiceAvailable ? '请在上方选择更倾向的方案；确认后继续执行。' : '当前宿主暂不能提交方案选择，本轮保持等待。') : null,
        choice.key === key && choice.error ? h('p', { role: 'alert', style: { ...body, marginTop: 8 } }, choice.error) : null,
        group?.audit?.issues?.length ? h('p', { role: 'status', style: { ...body, marginTop: 8 } },
          '编排提示：', group.audit.issues.map(issue => issue.message).join('；')) : null,
        group?.audit?.fallbackReason ? h('p', { style: { ...body, marginTop: 8 } }, `明确降级：${group.audit.fallbackReason}`) : null,
        group?.status !== 'cancelled' && group?.audit?.closeout ? h('p', { style: { ...body, marginTop: 8 } }, `收尾结论：${group.audit.closeout.verdict} · ${group.audit.closeout.reviewer}`) : null,
        group?.selectionReason ? h('p', { style: { ...body, marginTop: 8 } }, `选择依据：${group.selectionReason}`) : null,
        h('p', { style: { ...body, marginTop: 8, ...(!group?.summary ? small : {}) } },
          group?.summary || (group?.status === 'interrupted' ? '本轮已中断，尚未形成汇总。' : '等待参与者返回，由主 Agent 汇总。'))))
    }

    function AuditTool(props) {
      const labels = { pstack_preflight: '会话预检', pstack_verify: '独立验证', pstack_closeout: '收尾检查' }
      const raw = (props.block?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
      let result
      try { result = JSON.parse(raw) } catch { /* error text or in-progress */ }
      return h('div', { style: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, padding: 12, margin: '8px 0', fontSize: 13, lineHeight: 1.6 } },
        h('strong', null, labels[props.toolName] ?? 'pstack 检查'),
        h('div', { role: 'status' }, result?.verdict ?? result?.status ?? (props.phase === 'result' ? '检查未完成' : '执行中')),
        h('div', null, result?.message ?? result?.summary ?? (props.phase === 'result' ? raw : '等待实际执行结果')),
        result?.reviewer ? h('div', null, `验证者：${result.reviewer}`) : null,
        result?.resolved ? h('div', null, `解析结果：${result.resolved.route ?? '无可用路由'} · ${result.resolved.status}`) : null,
        ...(result?.findings ?? []).map((finding, index) => h('p', { key: index }, `${finding.title}：${finding.evidence}`)),
        result?.actualRoutes ? h('div', null, `实际模型：${Object.keys(result.actualRoutes).join('、') || '尚无输出证据'}`) : null,
        result?.log ? h('div', null, `日志检查：${result.log.ok ? '通过' : '未通过'} · ${result.log.mode === 'format-only' ? '仅格式，追加历史未验证' : result.log.mode === 'not-required' ? '本次无需日志审计' : '追加历史'}`) : null)
    }

    function formatCompactTokens(value) {
      const count = Number.isFinite(value) ? Math.max(0, value) : 0
      if (count < 1000) return String(Math.round(count))
      if (count < 1000000) {
        const scaled = count / 1000
        const rounded = scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10
        if (rounded >= 1000) return `${Math.round(count / 100000) / 10}M`
        return `${rounded}K`
      }
      const scaled = count / 1000000
      const rounded = scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10
      return `${rounded}M`
    }

    function formatExactTokens(value) {
      const count = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
      return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    function formatPercent(value) {
      return value === null || value === undefined ? '—' : `${value}%`
    }

    function fallbackTotals(usage) {
      if (!usage || typeof usage !== 'object') return null
      const uncachedInputTokens = Number.isFinite(usage.uncachedInputTokens) ? Math.max(0, usage.uncachedInputTokens) : 0
      const outputTokens = Number.isFinite(usage.outputTokens) ? Math.max(0, usage.outputTokens) : 0
      const cacheReadTokens = Number.isFinite(usage.cacheReadTokens) ? Math.max(0, usage.cacheReadTokens) : 0
      const cacheWriteTokens = Number.isFinite(usage.cacheWriteTokens) ? Math.max(0, usage.cacheWriteTokens) : 0
      const billedInputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
      const totalTokens = billedInputTokens + outputTokens
      if (totalTokens <= 0) return null
      const raw = billedInputTokens > 0 ? (cacheReadTokens / billedInputTokens) * 100 : null
      return {
        uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
        billedInputTokens, totalTokens,
        cacheHitPercent: raw === null ? null : cacheReadTokens >= billedInputTokens ? 100 : Math.min(99.9, Math.round(raw * 10) / 10),
      }
    }

    function turnForMessage(snapshot, messageId) {
      if (typeof messageId !== 'string' || messageId === '') return null
      if (!snapshot || !Array.isArray(snapshot.order) || !snapshot.nodes || typeof snapshot.nodes.get !== 'function') return null
      for (let index = snapshot.order.length - 1; index >= 0; index--) {
        const node = snapshot.nodes.get(snapshot.order[index])
        if (node?.kind !== 'turn-tail') continue
        const tail = node.data
        if (tail?.closing?.finalNode?.messageId !== messageId) continue
        return typeof tail.turn === 'number' && Number.isFinite(tail.turn) ? tail.turn : null
      }
      return null
    }

    const usageStores = new Map()

    function usageStoreFor(sessionId) {
      let store = usageStores.get(sessionId)
      if (store !== undefined) return store
      store = { data: null, error: '', listeners: new Set(), running: false, timer: null, generation: 0 }
      usageStores.set(sessionId, store)
      return store
    }

    function publishUsage(store) {
      for (const listener of [...store.listeners]) listener()
    }

    function fetchUsage(store, sessionId, generation) {
      const load = async () => {
        if (!store.running || store.generation !== generation) return
        try {
          const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(10000)
            : undefined
          const response = await fetch(`${BASE}/usage?session=${encodeURIComponent(sessionId)}`, {
            credentials: 'same-origin',
            signal,
          })
          const body = await response.json().catch(() => null)
          if (!store.running || store.generation !== generation) return
          if (response.ok && body?.ok) {
            store.data = { ...body, sourceSessionId: sessionId }
            store.error = ''
          } else {
            store.error = body?.reason || `HTTP ${response.status}`
          }
        } catch (loadError) {
          if (store.running && store.generation === generation) store.error = String(loadError?.message ?? loadError)
        } finally {
          if (store.running && store.generation === generation) {
            publishUsage(store)
            store.timer = setTimeout(load, 2000)
          }
        }
      }
      load()
    }

    function startUsage(sessionId) {
      const store = usageStoreFor(sessionId)
      if (store.running) return
      store.running = true
      store.generation += 1
      fetchUsage(store, sessionId, store.generation)
    }

    function stopUsage(sessionId) {
      const store = usageStores.get(sessionId)
      if (store === undefined) return
      store.running = false
      store.generation += 1
      if (store.timer !== null) {
        clearTimeout(store.timer)
        store.timer = null
      }
    }

    function useConversationUsage(sessionId) {
      const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
      const [, setRevision] = React.useState(0)
      React.useEffect(() => {
        if (key === '') return undefined
        const store = usageStoreFor(key)
        const listener = () => setRevision(value => value + 1)
        store.listeners.add(listener)
        startUsage(key)
        return () => {
          store.listeners.delete(listener)
          if (store.listeners.size === 0) stopUsage(key)
        }
      }, [key])
      const store = key === '' ? null : usageStoreFor(key)
      const data = store?.data && store.data.sourceSessionId === key ? store.data : null
      return { data, error: store?.error ?? '' }
    }

    function ConversationUsagePill(props) {
      const projected = typeof props.useProjection === 'function' ? props.useProjection('tokenUsage') : undefined
      const sessionId = props.sessionId
      const { data, error } = useConversationUsage(sessionId)
      const [open, setOpen] = React.useState(false)

      React.useEffect(() => {
        if (!open) return undefined
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKey = event => { if (event.key === 'Escape') setOpen(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      const currentData = data && data.sourceSessionId === sessionId ? data : null
      const apiTotals = currentData?.totals && Number.isFinite(currentData.totals.totalTokens) ? currentData.totals : null
      const isFallback = apiTotals === null
      const totals = apiTotals ?? fallbackTotals(projected)
      if (!totals || totals.totalTokens <= 0) return null

      const pillText = isFallback
        ? `当前会话 ${formatCompactTokens(totals.totalTokens)} tok`
        : `${formatCompactTokens(totals.totalTokens)} tok · 缓存命中 ${formatPercent(totals.cacheHitPercent)}`
      const title = isFallback ? '全量统计暂不可用，仅显示当前会话 Token 用量' : '查看本次对话全部模型与子代理的 Token 用量'
      const icon = h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
        style: { flex: 'none' },
      },
      h('ellipse', { cx: 12, cy: 5, rx: 9, ry: 3 }),
      h('path', { d: 'M3 5v14a9 3 0 0 0 18 0V5' }),
      h('path', { d: 'M3 12a9 3 0 0 0 18 0' }))
      const pill = h('button', {
        type: 'button',
        title,
        'aria-label': title,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        onClick: () => setOpen(value => !value),
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6, boxSizing: 'border-box',
          height: 'calc(28px + var(--dsh-content-font-delta, 0px))',
          maxWidth: '100%', padding: '1px 8px', border: 'none',
          borderRadius: 'var(--dsw-radius-sm, 6px)', background: 'transparent',
          color: open ? 'var(--dsw-alias-label-secondary, #666)' : 'var(--dsw-alias-label-tertiary, #888)',
          fontFamily: 'inherit', fontWeight: 'inherit',
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)',
          fontVariantNumeric: 'tabular-nums',
          lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
          whiteSpace: 'nowrap', cursor: 'pointer',
        },
      }, icon, h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, pillText))

      let panel = null
      if (open) {
        const row = (label, value, key) => h('div', { key, style: { display: 'contents' } },
          h('dt', { style: { color: 'var(--dsw-alias-label-tertiary, #888)' } }, label),
          h('dd', { style: { margin: 0, textAlign: 'right', color: 'var(--dsw-alias-label-secondary, #555)', fontVariantNumeric: 'tabular-nums' } }, value))
        const sectionTitle = text => h('div', {
          style: {
            margin: '14px 0 6px', paddingTop: 10, borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25))',
            color: 'var(--dsw-alias-label-primary, #222)', fontWeight: 500, fontSize: 12,
          },
        }, text)
        const stats = h('dl', { style: { display: 'grid', gridTemplateColumns: 'minmax(88px, auto) minmax(0, 1fr)', gap: '6px 16px', margin: 0 } },
          row('总计', `${formatExactTokens(totals.totalTokens)} tokens`, 'total'),
          row('缓存命中', formatPercent(totals.cacheHitPercent), 'hit'),
          row('输入（未缓存）', formatExactTokens(totals.uncachedInputTokens), 'input'),
          row('缓存读取', formatExactTokens(totals.cacheReadTokens), 'read'),
          row('缓存写入', formatExactTokens(totals.cacheWriteTokens), 'write'),
          row('输出', formatExactTokens(totals.outputTokens), 'output'))

        const routes = !isFallback && Array.isArray(currentData.routes) ? currentData.routes : []
        const routeNodes = routes.length === 0
          ? [h('div', { key: 'none', style: { color: 'var(--dsw-alias-label-tertiary, #888)' } }, '暂无模型用量')]
          : routes.map(route => h('div', { key: route.route, style: { padding: '4px 0' } },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 16, color: 'var(--dsw-alias-label-primary, #222)' } },
              h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, route.route === 'unknown' ? '未标注模型' : route.route),
              h('span', { style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } }, `${formatCompactTokens(route.totalTokens)} tokens`)),
            h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #888)', lineHeight: '17px', fontSize: 11 } },
              `输入 ${formatExactTokens(route.uncachedInputTokens)} · 缓存读 ${formatExactTokens(route.cacheReadTokens)} · 缓存写 ${formatExactTokens(route.cacheWriteTokens)} · 输出 ${formatExactTokens(route.outputTokens)} · 命中 ${formatPercent(route.cacheHitPercent)}`)))

        const sessions = !isFallback && Array.isArray(currentData.sessions) ? currentData.sessions.filter(entry => entry.totalTokens > 0) : []
        const sessionNodes = sessions.length === 0
          ? [h('div', { key: 'none', style: { color: 'var(--dsw-alias-label-tertiary, #888)' } }, '暂无会话用量')]
          : sessions.map(entry => h('div', { key: entry.id, style: { padding: '4px 0' } },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 16, color: 'var(--dsw-alias-label-primary, #222)' } },
              h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } },
                `${entry.isRoot ? '主会话' : '子代理'} · ${entry.label || entry.id.slice(0, 8)}`),
              h('span', { style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } }, `${formatCompactTokens(entry.totalTokens)} tokens`)),
            h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #888)', lineHeight: '17px', fontSize: 11 } },
              `${(entry.routes ?? []).map(route => route.route === 'unknown' ? '未标注模型' : route.route).join(' · ') || '—'} · 命中 ${formatPercent(entry.cacheHitPercent)}`)))

        const issues = !isFallback && Array.isArray(currentData.issues) ? currentData.issues : []
        const warning = issues.length > 0
          ? h('div', { style: { marginTop: 10, padding: '8px 10px', borderRadius: 6, background: 'rgba(255,170,0,.12)', color: 'var(--dsw-alias-label-secondary, #7a5b00)', fontSize: 11, lineHeight: '17px' } },
            `部分统计可能不完整：${issues.map(issue => issue.message).join('；')}`)
          : null

        const meta = isFallback
          ? (error ? `全量统计暂不可用（${error}），仅显示当前会话` : '全量统计暂不可用，仅显示当前会话')
          : `本次对话 · ${currentData.sessionCount ?? 0} 个会话 · ${currentData.subagentCount ?? 0} 个子代理`
        panel = h('div', {
          style: {
            position: 'fixed', inset: 0, zIndex: 1100, display: 'flex', alignItems: 'flex-end',
            justifyContent: 'center', padding: '12px 12px 88px',
          },
          onClick: () => setOpen(false),
        },
        h('div', { style: { position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.16)' } }),
        h('div', {
          role: 'dialog', 'aria-label': 'Token 用量', 'aria-modal': 'false',
          onClick: event => event.stopPropagation(),
          style: {
            position: 'relative', width: 'min(560px, calc(100vw - 24px))', maxHeight: 'min(72vh, 680px)',
            overflowY: 'auto', boxSizing: 'border-box', padding: 16,
            borderRadius: 'var(--dsw-radius-lg, 12px)',
            background: 'var(--dsw-specific-menu, var(--dsj-background-menu, #fff))',
            color: 'var(--dsw-alias-label-secondary, #555)',
            boxShadow: 'var(--dsw-elevation-prominent, 0 12px 32px rgba(0,0,0,.22))',
            fontSize: 12, lineHeight: '18px', fontVariantNumeric: 'tabular-nums',
          },
        },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16, marginBottom: 4 } },
          h('strong', { style: { color: 'var(--dsw-alias-label-primary, #222)', fontSize: 13 } }, 'Token 用量'),
          h('span', { style: { color: 'var(--dsw-alias-label-primary, #222)', fontVariantNumeric: 'tabular-nums' } }, `${formatExactTokens(totals.totalTokens)} tokens`)),
        h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #888)', marginBottom: 10, fontSize: 11 } }, meta),
        stats,
        sectionTitle('按模型'),
        routeNodes,
        sectionTitle('按会话'),
        sessionNodes,
        warning))
      }

      const target = typeof document !== 'undefined' && document.body ? document.body : null
      const renderedPanel = panel && ReactDOM && typeof ReactDOM.createPortal === 'function' && target
        ? ReactDOM.createPortal(panel, target)
        : panel
      return h('span', { style: { display: 'inline-flex', alignItems: 'center' } }, pill, renderedPanel)
    }

    function TurnUsagePill(props) {
      const turn = typeof props.useChat === 'function'
        ? props.useChat(snapshot => turnForMessage(snapshot, props.messageId))
        : null
      const sessionId = props.sessionId
      const { data } = useConversationUsage(sessionId)
      const [open, setOpen] = React.useState(false)

      React.useEffect(() => {
        if (!open) return undefined
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKey = event => { if (event.key === 'Escape') setOpen(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      const currentData = data && data.sourceSessionId === sessionId ? data : null
      const turnData = currentData?.pstack === true && Number.isFinite(turn) && Array.isArray(currentData.turns)
        ? currentData.turns.find(entry => entry.turn === turn)
        : null
      if (!turnData || !Number.isFinite(turnData.totalTokens) || turnData.totalTokens <= 0) return null

      const pillText = `本轮 ${formatCompactTokens(turnData.totalTokens)} tok · 缓存命中 ${formatPercent(turnData.cacheHitPercent)}`
      const title = '查看本轮对话全部模型与子代理的 Token 用量'
      const icon = h('svg', {
        width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
        style: { flex: 'none' },
      },
      h('ellipse', { cx: 12, cy: 5, rx: 9, ry: 3 }),
      h('path', { d: 'M3 5v14a9 3 0 0 0 18 0V5' }),
      h('path', { d: 'M3 12a9 3 0 0 0 18 0' }))
      const pill = h('button', {
        type: 'button',
        title,
        'data-pstack-usage-trigger': 'turn',
        'aria-label': title,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        onClick: () => setOpen(value => !value),
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 4, boxSizing: 'border-box',
          height: 'calc(28px + var(--dsh-content-font-delta, 0px))',
          maxWidth: '100%', padding: '4px 6px', border: 'none',
          borderRadius: 'var(--dsw-radius-sm, 6px)', background: 'transparent',
          color: open ? 'var(--dsw-alias-label-secondary, #666)' : 'var(--dsw-alias-label-tertiary, #888)',
          fontFamily: 'inherit', fontWeight: 'inherit',
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)',
          fontVariantNumeric: 'tabular-nums',
          lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
          whiteSpace: 'nowrap', cursor: 'pointer',
        },
      }, icon, h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, pillText))

      let panel = null
      if (open) {
        const row = (label, value, key) => h('div', { key, style: { display: 'contents' } },
          h('dt', { style: { color: 'var(--dsw-alias-label-tertiary, #888)' } }, label),
          h('dd', { style: { margin: 0, textAlign: 'right', color: 'var(--dsw-alias-label-secondary, #555)', fontVariantNumeric: 'tabular-nums' } }, value))
        const sectionTitle = text => h('div', {
          style: {
            margin: '14px 0 6px', paddingTop: 10, borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25))',
            color: 'var(--dsw-alias-label-primary, #222)', fontWeight: 500, fontSize: 12,
          },
        }, text)
        const stats = h('dl', { style: { display: 'grid', gridTemplateColumns: 'minmax(88px, auto) minmax(0, 1fr)', gap: '6px 16px', margin: 0 } },
          row('总计', `${formatExactTokens(turnData.totalTokens)} tokens`, 'total'),
          row('缓存命中', formatPercent(turnData.cacheHitPercent), 'hit'),
          row('输入（未缓存）', formatExactTokens(turnData.uncachedInputTokens), 'input'),
          row('缓存读取', formatExactTokens(turnData.cacheReadTokens), 'read'),
          row('缓存写入', formatExactTokens(turnData.cacheWriteTokens), 'write'),
          row('输出', formatExactTokens(turnData.outputTokens), 'output'))

        const routes = Array.isArray(turnData.routes) ? turnData.routes : []
        const routeNodes = routes.length === 0
          ? [h('div', { key: 'none', style: { color: 'var(--dsw-alias-label-tertiary, #888)' } }, '暂无模型用量')]
          : routes.map(route => h('div', { key: route.route, style: { padding: '4px 0' } },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 16, color: 'var(--dsw-alias-label-primary, #222)' } },
              h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, route.route === 'unknown' ? '未标注模型' : route.route),
              h('span', { style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } }, `${formatCompactTokens(route.totalTokens)} tokens`)),
            h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #888)', lineHeight: '17px', fontSize: 11 } },
              `输入 ${formatExactTokens(route.uncachedInputTokens)} · 缓存读 ${formatExactTokens(route.cacheReadTokens)} · 缓存写 ${formatExactTokens(route.cacheWriteTokens)} · 输出 ${formatExactTokens(route.outputTokens)} · 命中 ${formatPercent(route.cacheHitPercent)}`)))

        const sessionIds = new Set(Array.isArray(turnData.sessionIds) ? turnData.sessionIds : [])
        const sessions = Array.isArray(currentData.sessions)
          ? currentData.sessions.filter(entry => sessionIds.has(entry.id) && entry.totalTokens > 0)
          : []
        const sessionNodes = sessions.length === 0
          ? [h('div', { key: 'none', style: { color: 'var(--dsw-alias-label-tertiary, #888)' } }, '本轮无子代理用量')]
          : sessions.map(entry => h('div', { key: entry.id, style: { padding: '4px 0' } },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 16, color: 'var(--dsw-alias-label-primary, #222)' } },
              h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } },
                `子代理 · ${entry.label || entry.id.slice(0, 8)}`),
              h('span', { style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } }, `${formatCompactTokens(entry.totalTokens)} tokens`)),
            h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #888)', lineHeight: '17px', fontSize: 11 } },
              `${(entry.routes ?? []).map(route => route.route === 'unknown' ? '未标注模型' : route.route).join(' · ') || '—'} · 命中 ${formatPercent(entry.cacheHitPercent)}`)))

        panel = h('div', {
          style: {
            position: 'fixed', inset: 0, zIndex: 1100, display: 'flex', alignItems: 'flex-end',
            justifyContent: 'center', padding: '12px 12px 88px',
          },
          onClick: () => setOpen(false),
        },
        h('div', { style: { position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.16)' } }),
        h('div', {
          role: 'dialog', 'aria-label': '本轮 Token 用量', 'aria-modal': 'false',
          onClick: event => event.stopPropagation(),
          style: {
            position: 'relative', width: 'min(560px, calc(100vw - 24px))', maxHeight: 'min(72vh, 680px)',
            overflowY: 'auto', boxSizing: 'border-box', padding: 16,
            borderRadius: 'var(--dsw-radius-lg, 12px)',
            background: 'var(--dsw-specific-menu, var(--dsj-background-menu, #fff))',
            color: 'var(--dsw-alias-label-secondary, #555)',
            boxShadow: 'var(--dsw-elevation-prominent, 0 12px 32px rgba(0,0,0,.22))',
            fontSize: 12, lineHeight: '18px', fontVariantNumeric: 'tabular-nums',
          },
        },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16, marginBottom: 4 } },
          h('strong', { style: { color: 'var(--dsw-alias-label-primary, #222)', fontSize: 13 } }, '本轮 Token 用量'),
          h('span', { style: { color: 'var(--dsw-alias-label-primary, #222)', fontVariantNumeric: 'tabular-nums' } }, `${formatExactTokens(turnData.totalTokens)} tokens`)),
        h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #888)', marginBottom: 10, fontSize: 11 } }, `第 ${turn} 轮 · ${sessions.length} 个子代理`),
        stats,
        sectionTitle('按模型'),
        routeNodes,
        sectionTitle('子代理'),
        sessionNodes))
      }

      const target = typeof document !== 'undefined' && document.body ? document.body : null
      const renderedPanel = panel && ReactDOM && typeof ReactDOM.createPortal === 'function' && target
        ? ReactDOM.createPortal(panel, target)
        : panel
      return h('span', { 'data-pstack-usage-wrap': 'turn', style: { display: 'inline-flex', alignItems: 'center' } }, pill, renderedPanel)
    }

    const inject = ['slots']

    function apply(ctx) {
      const installUsageMerge = () => {
        if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function'
          || typeof document.head.appendChild !== 'function') return undefined
        const head = document.head
        const style = document.createElement('style')
        style.id = 'dsh-pstack-usage-merge'
        style.textContent = TURN_USAGE_MERGE_CSS
        head.appendChild(style)
        return () => {
          if (style.parentNode === head && typeof head.removeChild === 'function') head.removeChild(style)
        }
      }
      if (typeof ctx.effect === 'function') ctx.effect(installUsageMerge)
      else installUsageMerge()

      // No locale is registered, so none is claimed: a registration naming an
      // unregistered namespace is a lie the slot system may reject. And a seat
      // that throws must not take the others with it.
      const seat = (slot, spec, component, owner = ctx) => {
        try {
          owner.slots.inject(slot, () => owner.slots.register(spec, component))
          console.info('[dsh-pstack] seated ' + slot)
          return true
        } catch (error) {
          console.error('[dsh-pstack] failed to seat ' + slot, error)
          return false
        }
      }

      // The host addresses configuration by the installed package name.
      // Keep the prior keys as aliases for existing unscoped profile rows.
      for (const bundle of ['ds-harness-pstack', '@zzalancelot/dsh-pstack', 'dsh-pstack']) {
        seat('plugins.row.config',
          { name: 'plugins.row.config', key: `${bundle}#skill-pstack`, inject: () => ({}) },
          SettingsCard)
        seat('plugins.bundle.config',
          { name: 'plugins.bundle.config', key: bundle, inject: () => ({}) },
          SettingsCard)
      }
      // First cell of the composer tool row: the round mark sits at the very
      // left of the input, where the eye already is while typing.
      seat('conversation.input.left',
        { name: 'conversation.input.left', id: 'dsh-pstack-mode-mark', order: 0 },
        ModeMark)
      seat('conversation.composer.dock',
        { name: 'conversation.composer.dock', id: 'usage', order: 1, priority: -1 },
        ConversationUsagePill)
      seat('conversation.chat.assistant-actions',
        { name: 'conversation.chat.assistant-actions', id: 'pstack-usage', order: 30 },
        TurnUsagePill)
      seat('tool.call.toolview',
        { name: 'tool.call.toolview', key: 'pstack_collaboration' },
        CollaborationTool)
      const registerDiscussion = scope => {
        const events = scope.get?.('uiConversation')?.events
        if (typeof events?.register !== 'function') return
        try {
          const dispose = events.register(collaborationNode)
          if (!seat('conversation.chat.node', { name: 'conversation.chat.node', key: COLLAB_NODE }, CollaborationNode, scope)) {
            dispose()
            return
          }
          scope.effect(() => {
            standaloneCollaboration = true
            return () => { standaloneCollaboration = false }
          })
        } catch (error) {
          console.error('[dsh-pstack] standalone discussion unavailable', error)
        }
      }
      if (typeof ctx.inject === 'function') ctx.inject(['uiConversation'], registerDiscussion)
      for (const name of ['pstack_preflight', 'pstack_verify', 'pstack_closeout']) {
        seat('tool.call.toolview', { name: 'tool.call.toolview', key: name }, AuditTool)
      }
      console.info('[dsh-pstack] client half applied')
    }

    const module = { exports: {} }
    module.exports.apply = apply
    module.exports.inject = inject
    return module.exports
  },
})
