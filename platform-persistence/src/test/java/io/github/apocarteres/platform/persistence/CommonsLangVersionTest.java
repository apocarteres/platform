package io.github.apocarteres.platform.persistence;

import static org.assertj.core.api.Assertions.assertThat;

import java.lang.module.ModuleDescriptor.Version;
import java.util.UUID;
import liquibase.integration.spring.SpringLiquibase;
import org.apache.commons.lang3.StringUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.DefaultResourceLoader;
import org.springframework.jdbc.core.simple.JdbcClient;

// REQ-DEPS-004, REQ-DEPS-005
class CommonsLangVersionTest {

  private static final Version FIXED = Version.parse("3.22.0");

  @Test
  @DisplayName("В сборку попадает commons-lang3 не ниже закреплённой ядром 3.22.0, а не версия Spring Boot 4.0.10")
  void commonsLangIsTheFixedOne() {
    Version resolved = Version.parse(StringUtils.class.getPackage().getImplementationVersion());
    assertThat(resolved).isGreaterThanOrEqualTo(FIXED);
  }

  @Test
  @DisplayName("Liquibase с закреплённой commons-lang3 загружает строки из CSV: разбор кавычек и запятых идёт через opencsv")
  void liquibaseLoadsCsv() throws Exception {
    JdbcDataSource source = new JdbcDataSource();
    source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
    SpringLiquibase liquibase = new SpringLiquibase();
    liquibase.setDataSource(source);
    liquibase.setResourceLoader(new DefaultResourceLoader());
    liquibase.setChangeLog("classpath:commons-lang/changelog.yaml");
    liquibase.afterPropertiesSet();

    assertThat(JdbcClient.create(source).sql("SELECT title FROM loaded_row ORDER BY id").query(String.class).list())
      .containsExactly("Первая, с запятой", "С \"кавычками\"");
  }
}
